import type {
  SessionEventChange,
  SessionEventLikeEntry,
  SessionEventWindow,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionEventEntry } from '@deepseek-ai/dsh-api-session-controller/types'
import type {
  NativeJsonValue,
  NativeSessionChange,
  NativeSessionEvent,
  NativeSessionEventEntry,
  NativeSessionHistoryWindow,
} from './native-client.ts'

export function sessionEventOf(entry: SessionEventEntry | SessionEventLikeEntry): NativeSessionEventEntry {
  if (entry.type === 'transient') {
    return {
      type: 'transient',
      event: {
        type: 'assistant/live-chunk',
        seq: entry.event.seq,
        time: entry.event.time,
        data: {
          attemptId: entry.event.data.attemptId,
          turn: entry.event.data.turn,
          step: entry.event.data.step,
          chunk: nativeJsonValueOf(entry.event.data.chunk, 'assistant chunk'),
        },
      },
    }
  }
  const event = entry.event
  const type = event.type
  const seq = event.seq
  const time = event.time
  if (typeof type !== 'string' || typeof seq !== 'number' || typeof time !== 'number') {
    throw new TypeError('session event: invalid envelope')
  }
  const rawSurfaceOp = 'surfaceOp' in event ? event.surfaceOp : undefined
  const rawSourceEventSeqs = 'sourceEventSeqs' in event ? event.sourceEventSeqs : undefined
  const surfaceOp: NativeSessionEvent['surfaceOp'] = rawSurfaceOp === undefined || rawSurfaceOp === 'append'
    ? rawSurfaceOp
    : typeof rawSurfaceOp === 'object' && rawSurfaceOp !== null && !Array.isArray(rawSurfaceOp)
      && (rawSurfaceOp as Record<string, unknown>).op === 'replace'
      && typeof (rawSurfaceOp as Record<string, unknown>).startSeq === 'number'
      && typeof (rawSurfaceOp as Record<string, unknown>).endSeq === 'number'
      ? {
        op: 'replace',
        startSeq: (rawSurfaceOp as Record<string, unknown>).startSeq as number,
        endSeq: (rawSurfaceOp as Record<string, unknown>).endSeq as number,
      }
      : undefined
  if (rawSurfaceOp !== undefined && surfaceOp === undefined) throw new TypeError('session event: invalid surfaceOp')
  if (rawSourceEventSeqs !== undefined && (!Array.isArray(rawSourceEventSeqs)
    || !rawSourceEventSeqs.every((value: unknown) => typeof value === 'number'))) {
    throw new TypeError('session event: invalid sourceEventSeqs')
  }
  const sourceEventSeqs = rawSourceEventSeqs as readonly number[] | undefined
  return {
    type: 'event',
    event: {
      type,
      seq,
      time,
      data: nativeJsonValueOf(event.data, `session event ${type}`),
      ...event.ignorable === true ? { ignorable: true as const } : {},
      ...surfaceOp === undefined ? {} : { surfaceOp },
      ...sourceEventSeqs === undefined ? {} : { sourceEventSeqs },
    },
  }
}

export function nativeJsonValueOf(value: unknown, label = 'value'): NativeJsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (Array.isArray(value)) return value.map(item => nativeJsonValueOf(item, label))
  if (typeof value === 'object') {
    const output: Record<string, NativeJsonValue> = {}
    for (const [key, item] of Object.entries(value)) output[key] = nativeJsonValueOf(item, `${label}.${key}`)
    return output
  }
  throw new TypeError(`${label}: expected JSON data`)
}

function sessionChangeOf(change: SessionEventChange): NativeSessionChange {
  if (change.kind === 'settle-assistant') {
    return {
      kind: 'settle-assistant',
      attemptId: change.attemptId,
      ...change.entry === undefined ? {} : { entry: sessionEventOf(change.entry) },
    }
  }
  return { kind: change.kind, entries: change.entries.map(sessionEventOf) }
}

export interface NativeSessionWindowProjection {
  readonly source: SessionEventWindow
  readonly readEntries: () => readonly NativeSessionEventEntry[]
  readonly window: NativeSessionHistoryWindow
  readonly reconcileRequired: boolean
}

/** Project one immutable official cut without rematerializing an unchanged full window. */
export function projectNativeSessionWindow(
  source: SessionEventWindow,
  previous: NativeSessionWindowProjection | undefined,
  sameGeneration: boolean,
): NativeSessionWindowProjection {
  if (sameGeneration && previous !== undefined && Object.is(source, previous.source)) {
    const readEntries = previous.readEntries
    return {
      source,
      readEntries,
      reconcileRequired: false,
      window: {
        get entries() { return readEntries() },
        hasMore: previous.window.hasMore,
        revision: previous.window.revision,
        change: { kind: 'append', entries: [] },
      },
    }
  }

  const continuous = sameGeneration && previous !== undefined
    && source.revision === previous.source.revision + 1
    && (source.change.kind === 'append' || source.change.kind === 'settle-assistant')
  if (continuous) {
    const change = sessionChangeOf(source.change)
    let entries: readonly NativeSessionEventEntry[] | undefined
    const readEntries = (): readonly NativeSessionEventEntry[] => entries ??= source.entries.map(sessionEventOf)
    return {
      source,
      readEntries,
      reconcileRequired: false,
      window: {
        get entries() { return readEntries() },
        hasMore: source.hasMore,
        revision: source.revision,
        change,
      },
    }
  }

  const entries = source.entries.map(sessionEventOf)
  const readEntries = (): readonly NativeSessionEventEntry[] => entries
  return {
    source,
    readEntries,
    reconcileRequired: true,
    window: {
      entries,
      hasMore: source.hasMore,
      revision: source.revision,
      change: { kind: 'replace', entries },
    },
  }
}
