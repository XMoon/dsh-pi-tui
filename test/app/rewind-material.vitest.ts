/** Selected-window rewind material contracts. */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { rewindCandidateOfLoadedWindow } from '../../src/domain/session/rewind.ts'

function event<K extends string>(type: K, data: Record<string, unknown>, seq: number): SessionEvent {
  return { type, seq: SessionSeq(seq), time: 1_700_000_000_000 + seq, data } as SessionEvent
}

function turnStart(seq: number, turn: number): SessionEvent {
  return event('turn/start', { turn }, seq)
}

function turnEnd(seq: number, turn: number): SessionEvent {
  return event('turn/end', { turn, reason: { kind: 'completed' } }, seq)
}

function userMessage(seq: number, text: string, source: Record<string, unknown> = { kind: 'user' }): SessionEvent<'user/message'> {
  return event('user/message', {
    id: MessageId(`msg-${seq}`),
    role: 'user',
    content: [{ type: 'text', text }],
    source,
  }, seq) as SessionEvent<'user/message'>
}

function imageMessage(seq: number): SessionEvent<'user/message'> {
  const image: ContentBlock = {
    type: 'image',
    attachment: { attachmentId: `att-${seq}`, mediaType: 'image/png', bytes: 10, width: 10, height: 10 },
  } as ContentBlock
  return event('user/message', {
    id: MessageId(`msg-${seq}`),
    role: 'user',
    content: [image],
    source: { kind: 'user' },
  }, seq) as SessionEvent<'user/message'>
}

test('selected material requires a selected start and a proved predecessor', () => {
  const events = [turnStart(0, 1), userMessage(1, 'first'), turnEnd(2, 1)]
  assert.equal(rewindCandidateOfLoadedWindow(events, 0), undefined)
  assert.equal(rewindCandidateOfLoadedWindow(events, 99), undefined)
})

test('a completed non-human predecessor supplies the cut but an injected message is not restored', () => {
  const candidate = rewindCandidateOfLoadedWindow([
    turnStart(0, 1),
    userMessage(1, 'injected predecessor', { kind: 'plugin', plugin: 'system' }),
    turnEnd(2, 1),
    turnStart(3, 2),
    userMessage(4, 'injected before prompt', { kind: 'plugin', plugin: 'system' }),
    userMessage(5, 'exact human prompt'),
    turnEnd(6, 2),
  ], 3)
  assert.deepEqual(candidate, {
    forkAtSeq: 2,
    turn: 2,
    editorText: 'exact human prompt',
    hasNonTextContent: false,
  })
})

test('image-only selected material carries a non-text marker without staging data', () => {
  const candidate = rewindCandidateOfLoadedWindow([
    turnStart(0, 1), userMessage(1, 'first'), turnEnd(2, 1),
    turnStart(3, 2), imageMessage(4), turnEnd(5, 2),
  ], 3)
  assert.equal(candidate?.forkAtSeq, 2)
  assert.equal(candidate?.hasNonTextContent, true)
  assert.equal(candidate?.editorText, '')
})

test('selected rewind material recognizes a file-only prompt without staging attachment data', () => {
  const candidate = rewindCandidateOfLoadedWindow([
    turnStart(0, 0),
    userMessage(1, 'previous'),
    turnEnd(2, 0),
    turnStart(3, 1),
    event('user/message', { id: MessageId('file-prompt'), role: 'user', content: [{ type: 'file', attachment: { attachmentId: 'att-file-1', name: 'report.pdf', bytes: 12600 } }], source: { kind: 'user' } }, 4),
    turnEnd(5, 1),
  ], 3)
  assert.equal(candidate?.forkAtSeq, 2)
  assert.equal(candidate?.editorText, '')
  assert.equal(candidate?.hasNonTextContent, true)
})
