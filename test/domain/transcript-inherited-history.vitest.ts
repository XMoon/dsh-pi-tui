import assert from 'node:assert/strict'
import { test } from 'vitest'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TranscriptFolder } from '../../src/transcript.ts'

function makeLog(): {
  push(type: string, data: Record<string, unknown>): void
  events: SessionEvent[]
} {
  const events: SessionEvent[] = []
  return {
    events,
    push(type, data) {
      const seq = events.length
      events.push({ type, seq: SessionSeq(seq), time: 1_700_000_000_000 + seq, data } as SessionEvent)
    },
  }
}

function pushTurn(log: ReturnType<typeof makeLog>, turn: number, text: string): void {
  log.push('turn/start', { turn })
  log.push('user/message', {
    id: MessageId(`user-${turn}-${log.events.length}`),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  log.push('assistant/message', {
    turn,
    step: 0,
    message: {
      id: MessageId(`assistant-${turn}-${log.events.length}`),
      role: 'assistant',
      content: [{ type: 'text', text: `reply ${text}` }],
      source: { kind: 'model', provider: 'test', model: 'test' },
    },
  })
  log.push('turn/end', { turn, reason: { kind: 'completed' } })
}

function pushRead(log: ReturnType<typeof makeLog>, turn: number, callIdText: string, resultText: string): void {
  const callId = ToolCallId(callIdText)
  log.push('tool/call', { turn, step: 0, callId, name: 'read', arguments: '{}' })
  log.push('tool/result', {
    turn,
    step: 0,
    message: {
      id: MessageId(`result-${callIdText}`),
      role: 'tool',
      toolCallId: callId,
      content: [{ type: 'text', text: resultText }],
      source: { kind: 'tool', callId },
    },
  })
}

test('an inherited boundary splits same-turn reads and exposes grouped inherited facts', () => {
  const log = makeLog()
  pushRead(log, 0, 'read-parent', 'INHERITED_NEEDLE parent file')
  log.push('session/end-seed', { inherited: true })
  pushRead(log, 0, 'read-side', 'OWN_NEEDLE side file')

  const folder = new TranscriptFolder()
  folder.hydrate(log.events)

  const messages = folder.messages()
  const tools = messages.filter(message => message.kind === 'tool')
  assert.equal(tools.length, 2, 'the boundary must prevent a cross-boundary ReadGroupCard merge')
  assert.equal(tools[0]?.callCount, 1)
  assert.equal(tools[1]?.callCount, 1)
  assert.match(tools[0]?.result ?? '', /INHERITED_NEEDLE/)
  assert.match(tools[1]?.result ?? '', /OWN_NEEDLE/)

  assert.equal(folder.hasInheritedBoundary(), true)
  assert.equal(folder.inheritedEndMessageCount(), 1)
  assert.equal(folder.inheritedMessages().size, 1)
  assert.ok(folder.inheritedMessages().has(tools[0]!))
  assert.ok(!folder.inheritedMessages().has(tools[1]!))
  assert.equal(folder.firstOwnTurn(), 0)

  const inheritedMatch = folder.search('INHERITED_NEEDLE')[0]!
  const ownMatch = folder.search('OWN_NEEDLE')[0]!
  assert.equal(folder.isInheritedSearchMatch(inheritedMatch), true)
  assert.equal(folder.isInheritedSearchMatch(ownMatch), false)
})

test('an untagged end-seed and an empty inherited prefix never create inherited history', () => {
  const untagged = makeLog()
  pushTurn(untagged, 1, 'parent')
  untagged.push('session/end-seed', {})
  pushTurn(untagged, 2, 'own')
  const untaggedFolder = new TranscriptFolder()
  untaggedFolder.hydrate(untagged.events)
  assert.equal(untaggedFolder.hasInheritedBoundary(), false)
  assert.equal(untaggedFolder.inheritedEndMessageCount(), 0)
  assert.equal(untaggedFolder.inheritedMessages().size, 0)
  assert.equal(untaggedFolder.firstOwnTurn(), undefined)

  const empty = makeLog()
  empty.push('session/end-seed', { inherited: true })
  pushTurn(empty, 1, 'own')
  const emptyFolder = new TranscriptFolder()
  emptyFolder.hydrate(empty.events)
  assert.equal(emptyFolder.hasInheritedBoundary(), false)
  assert.equal(emptyFolder.inheritedEndMessageCount(), 0)
  assert.equal(emptyFolder.firstOwnTurn(), undefined)
})

test('the last tagged boundary wins and the inherited set keeps its reference across own appends', () => {
  const log = makeLog()
  pushTurn(log, 1, 'ancestor')
  log.push('session/end-seed', { inherited: true })
  pushTurn(log, 2, 'parent')
  log.push('session/end-seed', { inherited: true })
  pushTurn(log, 3, 'own')
  const folder = new TranscriptFolder()
  folder.hydrate(log.events)

  assert.equal(folder.hasInheritedBoundary(), true)
  assert.equal(folder.inheritedEndMessageCount(), 4, 'ancestor and parent output cards are inherited')
  assert.equal(folder.firstOwnTurn(), 3)
  const inherited = folder.inheritedMessages()
  assert.equal(inherited.size, 4)

  pushTurn(log, 4, 'later own')
  folder.apply(log.events.slice(-4))
  assert.equal(folder.firstOwnTurn(), 3)
  assert.equal(folder.inheritedMessages(), inherited, 'own-history appends must not replace the inherited set reference')
  assert.equal(folder.inheritedEndMessageCount(), 4)
  assert.equal(folder.isInheritedSearchMatch(folder.search('ancestor')[0]!), true)
  assert.equal(folder.isInheritedSearchMatch(folder.search('parent')[0]!), true)
  assert.equal(folder.isInheritedSearchMatch(folder.search('later own')[0]!), false)
})

test('own streaming hits the inherited cache while an inherited mutation and a new boundary invalidate it', () => {
  const log = makeLog()
  log.push('tool/call', {
    turn: 0,
    step: 0,
    callId: ToolCallId('read-inherited'),
    name: 'read',
    arguments: '{}',
  })
  log.push('session/end-seed', { inherited: true })
  log.push('turn/start', { turn: 1 })
  log.push('user/message', {
    id: MessageId('own-user'),
    role: 'user',
    content: [{ type: 'text', text: 'own prompt' }],
    source: { kind: 'user' },
  })
  const folder = new TranscriptFolder()
  folder.hydrate(log.events)

  const inherited = folder.inheritedMessages()
  assert.equal(inherited.size, 1)
  const scansBefore = folder.searchDiagnosticsForTest().inheritedScans
  const chunk = (text: string): void => {
    folder.applyLiveInput({
      kind: 'chunk',
      sessionId: 'side',
      attemptId: 'attempt-1',
      turn: 1,
      step: 0,
      time: 1_700_000_100_000,
      chunk: { type: 'text-delta', index: 0, text },
    })
  }
  chunk('partial')
  chunk(' answer')
  assert.equal(folder.inheritedMessages(), inherited, 'own streaming keeps the inherited set reference')
  assert.equal(folder.searchDiagnosticsForTest().inheritedScans, scansBefore,
    'own streaming hits the inherited cache without recomputing')

  log.push('tool/result', {
    turn: 0,
    step: 0,
    message: {
      id: MessageId('result-inherited'),
      role: 'tool',
      toolCallId: ToolCallId('read-inherited'),
      content: [{ type: 'text', text: 'late inherited result' }],
      source: { kind: 'tool', callId: ToolCallId('read-inherited') },
    },
  })
  folder.apply([log.events.at(-1)!])
  const afterMutation = folder.inheritedMessages()
  assert.equal(folder.searchDiagnosticsForTest().inheritedScans, scansBefore + 1,
    'an inherited item mutation invalidates the cache')
  assert.equal(afterMutation.size, 1)
  const [card] = afterMutation
  assert.ok(card !== undefined && card.kind === 'tool')
  assert.match(card.result, /late inherited result/)

  log.push('session/end-seed', { inherited: true })
  folder.apply([log.events.at(-1)!])
  const afterBoundary = folder.inheritedMessages()
  assert.notEqual(afterBoundary, afterMutation, 'a new inherited boundary replaces the cached set')
  assert.ok(afterBoundary.size > afterMutation.size, 'the moved boundary includes the own rows')
})
