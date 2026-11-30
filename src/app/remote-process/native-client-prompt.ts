import type { NativePromptResolution } from './native-client.ts'

export interface PromptResolutionEvent {
  readonly type: string
  readonly seq: number
  readonly data: unknown
  readonly surfaceOp?: 'append' | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }
}

interface PromptMessage {
  readonly id: string
  readonly source: unknown
}

type Occurrence = Exclude<NativePromptResolution, { readonly source: 'accepted-echo' }>

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${label}: expected an object`)
  return value as Record<string, unknown>
}

function message(value: unknown): PromptMessage {
  const entry = record(value, 'prompt message')
  if (typeof entry.id !== 'string' || entry.id === '') throw new TypeError('prompt message: invalid id')
  return { id: entry.id, source: entry.source }
}

function eventMessages(event: PromptResolutionEvent): readonly PromptMessage[] {
  if (event.type === 'user/message') return [message(event.data)]
  if (event.type !== 'agent/inbox/spliced') return []
  const inserted = record(event.data, 'inbox splice').inserted
  if (!Array.isArray(inserted)) throw new TypeError('inbox splice: invalid inserted array')
  return inserted.map(message)
}

function requestIdOfMessage(message: PromptMessage): string | undefined {
  if (typeof message.source !== 'object' || message.source === null || Array.isArray(message.source)) return undefined
  const source = message.source as Record<string, unknown>
  if (source.kind !== 'user' && source.kind !== 'retry') return undefined
  return typeof source.rpcId === 'string' && source.rpcId !== '' ? source.rpcId : undefined
}

function inboxTarget(event: PromptResolutionEvent): 'next-turn' | 'next-step' {
  const target = record(event.data, 'inbox splice').target
  if (target !== 'next-turn' && target !== 'next-step') throw new TypeError('inbox splice: invalid target')
  return target
}

function turnStep(events: readonly PromptResolutionEvent[], userSeq: number): { readonly turn?: number; readonly step?: number } {
  let turn: number | undefined
  let step: number | undefined
  for (const event of events) {
    if (event.seq >= userSeq) break
    if (event.type === 'turn/start') {
      const value = record(event.data, 'turn start').turn
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new TypeError('turn start: invalid turn')
      turn = value
      step = undefined
    } else if (event.type === 'step/start' && turn !== undefined) {
      const data = record(event.data, 'step start')
      if (data.turn !== turn) continue
      if (typeof data.step !== 'number' || !Number.isSafeInteger(data.step)) throw new TypeError('step start: invalid step')
      step = data.step
    }
  }
  return { ...turn === undefined ? {} : { turn }, ...step === undefined ? {} : { step } }
}

/** Fold one complete, chronological fixed-cut sample into official prompt evidence. */
export function promptResolutionOf(
  events: readonly PromptResolutionEvent[],
  requestId: string,
): Occurrence | undefined {
  let inheritedCut = -1
  for (const event of events) {
    if (event.type !== 'session/end-seed') continue
    const data = record(event.data, 'session end-seed')
    if (data.inherited === true) inheritedCut = event.seq
  }

  const inheritedMessages = new Set<string>()
  for (const event of events) {
    if (event.seq > inheritedCut) continue
    for (const entry of eventMessages(event)) inheritedMessages.add(entry.id)
  }

  const occurrences = new Map<string, { readonly seq: number; readonly value: Occurrence }>()
  for (const event of events) {
    if (event.seq <= inheritedCut) continue
    if (event.type === 'user/message' && event.surfaceOp !== undefined && event.surfaceOp !== 'append' && event.surfaceOp.op === 'replace') continue
    const messages = eventMessages(event)
    if (messages.length === 0) continue
    for (const entry of messages) {
      if (inheritedMessages.has(entry.id) || requestIdOfMessage(entry) !== requestId) continue
      const value: Occurrence = event.type === 'user/message'
        ? { source: 'user-message', requestId, messageId: entry.id, seq: event.seq, ...turnStep(events, event.seq) }
        : { source: 'inbox-insertion', requestId, messageId: entry.id, target: inboxTarget(event), seq: event.seq }
      const current = occurrences.get(entry.id)
      if (current === undefined || (current.value.source === 'inbox-insertion' && value.source === 'user-message')) {
        occurrences.set(entry.id, { seq: event.seq, value })
      }
    }
  }

  let selected: { readonly seq: number; readonly value: Occurrence } | undefined
  for (const occurrence of occurrences.values()) {
    if (selected === undefined || occurrence.seq < selected.seq) selected = occurrence
  }
  return selected?.value
}
