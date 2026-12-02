import type {
  SessionEventChange,
  SessionEventLikeEntry,
  SessionEventWindow,
  SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionEventEntry } from '@deepseek-ai/dsh-api-session-controller/types'
import type {
  NativeContextPressure,
  NativeFailure,
  NativeJsonValue,
  NativeLocalizedText,
  NativePlanProjection,
  NativeQuestionIntent,
  NativeQuestionItem,
  NativeSessionChange,
  NativeSessionEvent,
  NativeSessionEventEntry,
  NativeSessionHistoryWindow,
  NativeSessionProjections,
  NativeSessionSnapshot,
  NativeTokenUsage,
  NativeUserQuestionProjection,
} from './native-client.ts'

/** The ordered official projection faces one owned Session samples. */
export const NATIVE_PROJECTION_KEYS = ['title', 'plan', 'tokenUsage', 'contextPressure', 'userQuestions', 'inbox'] as const

/** The raw official projection load state, before the public currentness face. */
export type NativeProjectionRawState = 'idle' | 'loading' | 'ready' | 'error' | 'migration-required'

/** One immutable sample of the official projection units and their load state. */
export interface NativeProjectionSample {
  readonly state: NativeProjectionRawState
  readonly error: unknown
  /** The raw official values in `NATIVE_PROJECTION_KEYS` order. */
  readonly values: readonly unknown[]
}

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

/** The official change kinds that carry one real adjacent delta. */
type SessionEventDelta = Extract<SessionEventChange, { readonly kind: 'append' | 'settle-assistant' }>

function sessionChangeOf(change: SessionEventDelta): NativeSessionChange {
  if (change.kind === 'settle-assistant') {
    return {
      kind: 'settle-assistant',
      attemptId: change.attemptId,
      ...change.entry === undefined ? {} : { entry: sessionEventOf(change.entry) },
    }
  }
  return { kind: 'append', entries: change.entries.map(sessionEventOf) }
}

export interface NativeSessionWindowProjection {
  readonly source: SessionEventWindow
  readonly readEntries: () => readonly NativeSessionEventEntry[]
  readonly window: NativeSessionHistoryWindow
}

/**
 * Project one immutable official cut. The same source is a visible-state
 * publication, an adjacent append/settle is that real delta, and every other
 * cut (first, gap, replace, prepend, different source) is a complete baseline.
 */
export function projectNativeSessionWindow(
  source: SessionEventWindow,
  previous: NativeSessionWindowProjection | undefined,
): NativeSessionWindowProjection {
  if (previous !== undefined && Object.is(source, previous.source)) {
    const readEntries = previous.readEntries
    return {
      source,
      readEntries,
      window: {
        get entries() { return readEntries() },
        hasMore: previous.window.hasMore,
        revision: previous.window.revision,
        change: { kind: 'state' },
      },
    }
  }

  if (previous !== undefined && source.revision === previous.source.revision + 1
    && (source.change.kind === 'append' || source.change.kind === 'settle-assistant')) {
    const change = sessionChangeOf(source.change)
    let entries: readonly NativeSessionEventEntry[] | undefined
    const readEntries = (): readonly NativeSessionEventEntry[] => entries ??= source.entries.map(sessionEventOf)
    return {
      source,
      readEntries,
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
    window: {
      entries,
      hasMore: source.hasMore,
      revision: source.revision,
      change: { kind: 'baseline' },
    },
  }
}

export function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label}: expected an object`)
  }
  return value as Record<string, unknown>
}

export function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

export function nullableStringOf(value: unknown, label: string): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || value === '') throw new TypeError(`${label}: invalid value`)
  return value
}

export function localizedTextOf(value: unknown): NativeLocalizedText {
  if (typeof value === 'string') return value
  const record = recordOf(value, 'localized text')
  if (typeof record.en !== 'string') throw new TypeError('localized text: English entry is required')
  const output: { en: string; [locale: string]: string } = { en: record.en }
  for (const [locale, text] of Object.entries(record)) {
    if (typeof text !== 'string') throw new TypeError('localized text: every entry must be a string')
    if (locale !== 'en') output[locale] = text
  }
  return output
}

export function failureDtoOf(value: unknown): NativeFailure {
  const failure = recordOf(value, 'remote failure')
  if (typeof failure.code !== 'string' || typeof failure.message !== 'string') throw new TypeError('remote failure: invalid fields')
  return { code: failure.code, message: failure.message }
}

export function planOf(value: unknown): NativePlanProjection {
  const plan = recordOf(value, 'plan projection')
  if (typeof plan.active !== 'boolean' || typeof plan.pending !== 'boolean') throw new TypeError('plan projection: invalid fields')
  return { active: plan.active, pending: plan.pending }
}

function tokenUsageOf(value: unknown): NativeTokenUsage {
  const usage = recordOf(value, 'token usage')
  const keys = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
  for (const key of keys) {
    if (typeof usage[key] !== 'number' || !Number.isSafeInteger(usage[key]) || (usage[key] as number) < 0) {
      throw new TypeError('token usage: invalid counters')
    }
  }
  return {
    uncachedInputTokens: usage.uncachedInputTokens as number,
    outputTokens: usage.outputTokens as number,
    cacheReadTokens: usage.cacheReadTokens as number,
    cacheWriteTokens: usage.cacheWriteTokens as number,
  }
}

function contextPressureOf(value: unknown): NativeContextPressure {
  const pressure = recordOf(value, 'context pressure')
  const output: { pressureTokens?: number; projectedTokens?: number; contextWindow?: number } = {}
  for (const key of ['pressureTokens', 'projectedTokens', 'contextWindow'] as const) {
    const value = pressure[key]
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError('context pressure: invalid value')
      output[key] = value
    }
  }
  return output
}

function questionAnswerOf(value: unknown): NativeUserQuestionProjection['settled'][number]['answers'][number] {
  const answer = recordOf(value, 'question answer')
  if (typeof answer.id !== 'string' || !Array.isArray(answer.selected) || !answer.selected.every(item => typeof item === 'string')) {
    throw new TypeError('question answer: invalid fields')
  }
  const custom = optionalString(answer, 'custom')
  return { id: answer.id, selected: answer.selected as string[], ...custom === undefined ? {} : { custom } }
}

function questionIntentOf(value: unknown): NativeQuestionIntent {
  const intent = recordOf(value, 'question intent')
  if (intent.kind === 'plan-review') {
    if (typeof intent.approve !== 'string') throw new TypeError('plan-review intent: approve is required')
    const callId = optionalString(intent, 'callId')
    return { kind: 'plan-review', approve: intent.approve, ...callId === undefined ? {} : { callId } }
  }
  if (intent.kind === 'approval') {
    if (typeof intent.approve !== 'string' || typeof intent.reject !== 'string') {
      throw new TypeError('approval intent: approve and reject are required')
    }
    const always = optionalString(intent, 'always')
    const subject = intent.subject === undefined ? undefined : (() => {
      const value = recordOf(intent.subject, 'approval subject')
      if (typeof value.name !== 'string') throw new TypeError('approval subject: name is required')
      const icon = optionalString(value, 'icon')
      return { name: value.name, ...icon === undefined ? {} : { icon } }
    })()
    const display = intent.display === undefined ? undefined : (() => {
      const value = recordOf(intent.display, 'approval display')
      const question = localizedTextOf(value.question)
      if (typeof question === 'string') throw new TypeError('approval display: question must be localized')
      const detail = value.detail === undefined ? undefined : localizedTextOf(value.detail)
      const approve = value.approve === undefined ? undefined : localizedTextOf(value.approve)
      if ((detail !== undefined && typeof detail === 'string') || (approve !== undefined && typeof approve === 'string')) {
        throw new TypeError('approval display: detail and approve must be localized')
      }
      return {
        question,
        ...detail === undefined ? {} : { detail },
        ...approve === undefined ? {} : { approve },
      }
    })()
    return {
      kind: 'approval',
      approve: intent.approve,
      reject: intent.reject,
      ...always === undefined ? {} : { always },
      ...subject === undefined ? {} : { subject },
      ...display === undefined ? {} : { display },
    }
  }
  throw new TypeError('question intent: unknown kind')
}

export function questionItemOf(value: unknown): NativeQuestionItem {
  const item = recordOf(value, 'question item')
  if (typeof item.id !== 'string' || typeof item.question !== 'string') throw new TypeError('question item: invalid identity')
  const detail = optionalString(item, 'detail')
  const header = optionalString(item, 'header')
  const options = item.options === undefined ? undefined : (() => {
    if (!Array.isArray(item.options)) throw new TypeError('question item: invalid options')
    return item.options.map(optionValue => {
      const option = recordOf(optionValue, 'question option')
      if (typeof option.label !== 'string') throw new TypeError('question option: label is required')
      const description = optionalString(option, 'description')
      return { label: option.label, ...description === undefined ? {} : { description } }
    })
  })()
  if (item.multiSelect !== undefined && typeof item.multiSelect !== 'boolean') throw new TypeError('question item: invalid multiSelect')
  return {
    id: item.id,
    question: item.question,
    ...detail === undefined ? {} : { detail },
    ...header === undefined ? {} : { header },
    ...options === undefined ? {} : { options },
    ...item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect },
    ...item.intent === undefined ? {} : { intent: questionIntentOf(item.intent) },
  }
}

export function userQuestionsOf(value: unknown): NativeUserQuestionProjection {
  const projection = recordOf(value, 'user questions projection')
  if (!Array.isArray(projection.active) || !Array.isArray(projection.settled)) throw new TypeError('user questions projection: invalid arrays')
  return {
    active: projection.active.map(value => {
      const active = recordOf(value, 'pending question')
      if (typeof active.callId !== 'string' || !Array.isArray(active.questions)
        || (active.state !== 'open' && active.state !== 'continued')) {
        throw new TypeError('pending question: invalid fields')
      }
      return { callId: active.callId, questions: active.questions.map(questionItemOf), state: active.state }
    }),
    settled: projection.settled.map(value => {
      const settled = recordOf(value, 'settled question')
      if (typeof settled.callId !== 'string' || !Array.isArray(settled.answers)) throw new TypeError('settled question: invalid fields')
      return { callId: settled.callId, answers: settled.answers.map(questionAnswerOf) }
    }),
  }
}

export function inboxOf(value: unknown): Extract<NativeSessionProjections, { readonly state: 'current' }>['inbox'] {
  const inbox = recordOf(value, 'inbox projection')
  if (!Array.isArray(inbox['next-turn']) || !Array.isArray(inbox['next-step'])) throw new TypeError('inbox projection: invalid arrays')
  return {
    'next-turn': inbox['next-turn'].map(value => nativeJsonValueOf(value, 'inbox message')),
    'next-step': inbox['next-step'].map(value => nativeJsonValueOf(value, 'inbox message')),
  }
}

/**
 * The ONE projection currentness classifier: the official `ready` load result,
 * or an open Session whose units are still on their initial idle state.
 * Everything else is unavailable; a cached value is never current.
 */
export type NativeProjectionFace =
  | { readonly state: 'current' }
  | { readonly state: 'unavailable'; readonly reason: 'idle' | 'loading' | 'migration-required' | 'error' }

export function projectionFaceOf(
  openState: NativeSessionSnapshot['openState'],
  state: NativeProjectionRawState,
): NativeProjectionFace {
  if (state === 'error') return { state: 'unavailable', reason: 'error' }
  if (state === 'ready' || (openState === 'open' && state === 'idle')) return { state: 'current' }
  return { state: 'unavailable', reason: state }
}

export function projectionsCurrent(openState: NativeSessionSnapshot['openState'], state: NativeProjectionRawState): boolean {
  return projectionFaceOf(openState, state).state === 'current'
}

function currentProjectionValues(values: readonly unknown[]): NativeSessionProjections {
  const [title, plan, tokenUsage, contextPressure, userQuestions, inbox] = values
  return {
    state: 'current',
    ...title === undefined ? {} : { title: nullableStringOf(title, 'title projection') },
    ...plan === undefined ? {} : { plan: planOf(plan) },
    ...tokenUsage === undefined ? {} : { tokenUsage: tokenUsageOf(tokenUsage) },
    ...contextPressure === undefined ? {} : { contextPressure: contextPressureOf(contextPressure) },
    ...userQuestions === undefined ? {} : { userQuestions: userQuestionsOf(userQuestions) },
    ...inbox === undefined ? {} : { inbox: inboxOf(inbox) },
  }
}

/** Map the official projection sample onto the public current/unavailable face. */
export function nativeSessionProjectionsOf(
  openState: NativeSessionSnapshot['openState'],
  sample: NativeProjectionSample,
): NativeSessionProjections {
  const face = projectionFaceOf(openState, sample.state)
  if (face.state === 'current') return currentProjectionValues(sample.values)
  return face.reason === 'error'
    ? { state: 'unavailable', reason: 'error', error: failureDtoOf(sample.error) }
    : { state: 'unavailable', reason: face.reason }
}

/** Map one official Session snapshot with its same-sample projection facts. */
export function nativeSessionSnapshotOf(
  snapshot: SessionSnapshot,
  sample: NativeProjectionSample,
): NativeSessionSnapshot {
  return {
    sessionId: snapshot.sessionId,
    pendingSubmissions: snapshot.pendingSubmissions.map(submission => ({
      requestId: submission.requestId,
      placement: submission.placement,
      time: submission.time,
      text: submission.text,
      attachments: submission.attachments.map(attachment => attachment.type === 'file'
        ? { type: 'file', value: {
          attachmentId: attachment.value.attachmentId,
          name: attachment.value.name,
          bytes: attachment.value.bytes,
        } }
        : { type: 'image', value: {
          ...typeof attachment.value.previewUrl === 'string' && attachment.value.previewUrl !== ''
            ? { previewUrl: attachment.value.previewUrl }
            : {},
          ...attachment.value.name === undefined ? {} : { name: attachment.value.name },
          ...attachment.value.width === undefined ? {} : { width: attachment.value.width },
          ...attachment.value.height === undefined ? {} : { height: attachment.value.height },
        } }),
    })),
    running: snapshot.running,
    subagent: snapshot.subagent === null ? null : {
      parentSessionId: snapshot.subagent.address.parentSessionId,
      childSessionId: snapshot.subagent.address.childSessionId,
      mode: snapshot.subagent.address.mode,
    },
    removed: snapshot.removed,
    openState: snapshot.openState,
    openError: snapshot.openError === null ? null : failureDtoOf(snapshot.openError),
    historyWasPartial: snapshot.historyWasPartial,
    blank: snapshot.blank,
    lastAgentError: snapshot.lastAgentError,
    awaitingFirstTurn: snapshot.awaitingFirstTurn,
    projections: nativeSessionProjectionsOf(snapshot.openState, sample),
  }
}
