/**
 * The Direct Session Markdown adapter (S5-PR3 official Markdown export): the
 * ONLY Direct Host Markdown adapter. It delegates to the public DSH Host
 * primitives — the official `sessionQuery.readSession` complete committed
 * logical snapshot, the optional `sessionPersistence.stat` artifact path and
 * the official `formatSessionMarkdown` formatter — and never reproduces them
 * Client-side.
 *
 * Locality: the Markdown CONTENT is Host-owned; the Client only writes the
 * returned bytes to a Client-selected file. No Agent is created or retained,
 * no Session is made live, and no output is written here. Absent official
 * services answer `unavailable`; an official not-found code is `none`; every
 * other failure rejects.
 *
 * Full contract: docs/architecture/host-client.md.
 * @module @xmoon76/dsh-pi-tui/runtime/direct/session-markdown-direct
 */

import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { formatSessionMarkdown } from '@deepseek-ai/dsh-session-log-export'
import type { SessionMarkdownReadResult, SessionMarkdownPort } from '../session-markdown-port.ts'

/** The structural host context the adapter reads (the same narrow seam as the
 * other Direct adapters; the official service objects converge to the
 * structural faces below only at this adapter boundary). */
export interface HostContextLike {
  get(name: string): unknown
}

/** The official `sessionQuery.readSession` face this adapter consumes. */
interface SessionQueryLike {
  readSession(sessionId: SessionId): Promise<{ readonly events: readonly SessionEvent[] }>
}

/** The official `sessionPersistence.stat` face this adapter consumes (only
 * the optional materialized artifact path reaches the formatter). */
interface SessionPersistenceLike {
  stat(
    sessionId: SessionId,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{
    readonly location?: { readonly path?: string }
    readonly formatStatus?: 'current' | 'migration-required'
  } | undefined>
}

/** The official stable Session Query not-found machine code. */
const SESSION_QUERY_SESSION_NOT_FOUND = 'SESSION_QUERY_SESSION_NOT_FOUND'

/** The official header-only format fact used by the Inspector and the selected
 *  Session Fork preflight. It reads the SAME `sessionPersistence.stat` seam and
 *  never opens, retains, migrates or reads the Session log. The result keeps
 *  "capability absent", "record absent" and "record observed" distinct so a
 *  selected Fork never treats an unprovable format as current. */
export type DirectSessionFormatStat =
  | { readonly kind: 'observed'; readonly formatStatus?: 'current' | 'migration-required' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unavailable' }

export async function directSessionFormatStat(
  ctx: HostContextLike,
  sessionId: string,
  signal?: AbortSignal,
): Promise<DirectSessionFormatStat> {
  const persistence = ctx.get('sessionPersistence') as SessionPersistenceLike | undefined
  if (persistence === undefined) return { kind: 'unavailable' }
  const snapshot = await persistence.stat(SessionId(sessionId), signal === undefined ? undefined : { signal })
  if (snapshot === undefined) return { kind: 'absent' }
  return { kind: 'observed', ...(snapshot.formatStatus === undefined ? {} : { formatStatus: snapshot.formatStatus }) }
}

/** The Direct `SessionMarkdownPort` adapter: official Host Markdown read. */
export class DirectSessionMarkdown implements SessionMarkdownPort {
  private readonly ctx: HostContextLike

  constructor(ctx: HostContextLike) {
    this.ctx = ctx
  }

  /** Session Workspace PR2: the official header-only cold `stat`. It performs
   *  no open/migration/retain; an absent capability or not-found answers
   *  `undefined` to the Inspector source's truthful `unavailable`. */
  async inspectorStat(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{ readonly formatStatus?: 'current' | 'migration-required' } | undefined> {
    const stat = await directSessionFormatStat(this.ctx, sessionId, signal)
    return stat.kind === 'observed'
      ? { ...(stat.formatStatus === undefined ? {} : { formatStatus: stat.formatStatus }) }
      : undefined
  }

  /** Session Workspace PR2: ONE caller-owned non-activating exact observation.
   *  The returned lease MUST be disposed by the caller; a missing capability
   *  answers `undefined`. */
  async inspectorObservation(sessionId: string, signal: AbortSignal): Promise<{
    readonly header: { readonly id: unknown }
    readonly projections?: {
      readonly asOfSeq: number
      readonly values?: Readonly<Record<string, unknown>>
    }
    [Symbol.dispose](): void
  } | undefined> {
    const query = this.ctx.get('sessionQuery') as {
      observeSession?(
        sessionId: SessionId,
        options?: { readonly signal?: AbortSignal; readonly projectionMode?: 'all' | 'none' },
      ): Promise<{
        readonly header: { readonly id: unknown }
        readonly projections?: {
          readonly asOfSeq: number
          readonly values?: Readonly<Record<string, unknown>>
        }
        [Symbol.dispose](): void
      }>
    } | undefined
    if (query?.observeSession === undefined) return undefined
    return query.observeSession(SessionId(sessionId), { signal, projectionMode: 'all' })
  }

  async read(sessionId: string, signal?: AbortSignal): Promise<SessionMarkdownReadResult> {
    signal?.throwIfAborted()
    // The official route's own order: no session-query service means the
    // official Markdown capability is unavailable, never an empty transcript.
    const query = this.ctx.get('sessionQuery') as SessionQueryLike | undefined
    if (query === undefined) return { kind: 'unavailable' }
    const id = SessionId(sessionId)
    try {
      // `readSession` has no cancellation parameter; abort is observed
      // before and after the awaited read exactly like the official route.
      const snapshot = await query.readSession(id)
      signal?.throwIfAborted()
      const persistence = this.ctx.get('sessionPersistence') as SessionPersistenceLike | undefined
      const stat = await persistence?.stat(id, { signal })
      signal?.throwIfAborted()
      return {
        kind: 'ready',
        markdown: formatSessionMarkdown(snapshot.events, stat?.location?.path),
      }
    } catch (error) {
      signal?.throwIfAborted()
      // Only the official stable machine code proves the Session absent; any
      // other failure stays a real rejection.
      if (error instanceof Error && 'code' in error
        && error.code === SESSION_QUERY_SESSION_NOT_FOUND) {
        return { kind: 'none' }
      }
      throw error
    }
  }
}
