/**
 * PR4/F4 hardening: malformed and legacy Context sources must degrade safely
 * through the REAL fold + presentation pipeline. Every unreadable shape stays
 * a standalone generic Context row — never ambient, never a fabricated
 * summary/sender/label — and a legacy session-reference keeps its recall role.
 * @module @xmoon76/dsh-pi-tui/context-hardening.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { contextFormOf, isAmbientContext } from '../../src/domain/transcript/context-semantics.ts'
import {
  clusterAdjacentAmbientContext,
  contextPresentationKind,
  isNoticeContext,
  isRecallContext,
  isRelayContext,
} from '../../src/tui/transcript/context-structure.ts'
import { contextClusterSummaryParts } from '../../src/tui/transcript/context-summary.ts'
import { formatContextClusterHeader } from '../../src/tui/components/transcript/context-cluster.ts'
import { projectTranscriptStructure, workContextCarriageOf } from '../../src/tui/transcript/structure.ts'
import { NoticeContextRow, RecallContextRow, RelayContextRow } from '../../src/tui/components/transcript/context-row.ts'
import { TranscriptFolder, type TranscriptMessage } from '../../src/transcript.ts'

type SystemRow = Extract<TranscriptMessage, { kind: 'system' }>

function eventAt(type: string, data: Record<string, unknown>, time: number, seq: number): SessionEvent {
  return { type, seq, time, data } as SessionEvent
}

/** Fold one injected-context source through the REAL user/message path. */
function foldSource(source: unknown, text = 'injected body'): TranscriptMessage | undefined {
  const folder = new TranscriptFolder()
  folder.apply([eventAt('turn/start', { turn: 0 }, 1000, 0)])
  folder.apply([eventAt('user/message', {
    id: MessageId('ctx'), role: 'user',
    content: [{ type: 'text', text }],
    source,
  }, 1001, 1)])
  return folder.messages().find(message => message.kind === 'system' && message.context === true)
}

function systemRow(overrides: Partial<SystemRow> & { contextPresentation?: SystemRow['contextPresentation'] }): SystemRow {
  return { kind: 'system', turn: 0, text: 'body', context: true, ...overrides }
}

/** The visible text of one rendered row, with ANSI SGR sequences removed. */
function plain(row: string): string {
  return row.replace(/\x1B\[[0-9;]*m/g, '')
}

// --- 4.1 source matrix ----------------------------------------------------

test('unreadable or future Context sources retain the payload without inventing provenance', () => {
  const cases: ReadonlyArray<readonly [unknown, string | undefined, string | undefined]> = [
    [null, undefined, undefined],
    [undefined, undefined, undefined],
    ['legacy', undefined, undefined],
    [7, undefined, undefined],
    [[], undefined, undefined],
    [{}, undefined, undefined],
    [{ kind: '' }, undefined, undefined],
    [{ kind: 3 }, undefined, undefined],
    [{ kind: 'future-runtime-source' }, 'future-runtime-source', 'future-runtime-source'],
    [{ kind: 'plugin', form: '' }, 'plugin', 'plugin'],
    [{ kind: 'plugin', form: 9 }, 'plugin', 'plugin'],
    [{ kind: 'plugin', form: 'future-form-v9' }, 'plugin', 'plugin'],
  ]
  for (const [source, kind, label] of cases) {
    const row = foldSource(source)
    assert.ok(row?.kind === 'system' && row.context === true)
    assert.equal(row.text, 'injected body')
    assert.equal(row.label, label)
    assert.equal(row.summary, undefined)
    assert.equal(row.contextPresentation?.sourceKind, kind)
    assert.equal(row.contextPresentation?.senderSessionId, undefined)
    assert.equal(contextFormOf(row), undefined)
    assert.equal(contextPresentationKind(row), 'generic')
    assert.equal(isAmbientContext(row), false)
  }

  // A valid declared form remains authoritative, even with unreadable
  // producer metadata. Missing labels fall back only to the real kind.
  for (const [source, expectedKind, expectedLabel, expectedRole] of [
    [{ form: 'instructions' }, undefined, undefined, 'ambient'],
    [{ kind: 'plugin', form: 'snapshot' }, 'plugin', 'plugin', 'ambient'],
    [{ kind: 'skill-invocation', form: 'catalog' }, 'skill-invocation', 'skill-invocation', 'ambient'],
    [{ kind: 'agent-instructions', form: 'instructions' }, 'agent-instructions', 'agent-instructions', 'ambient'],
    [{ kind: 'agent-instructions', form: 'instructions', changes: 'AGENTS.md' }, 'agent-instructions', 'agent-instructions', 'ambient'],
    [{ kind: 'agent-instructions', form: 'instructions', changes: [null, 3, {}, { path: '' }, { path: 7 }] }, 'agent-instructions', 'agent-instructions', 'ambient'],
    [{ kind: 'session-reference', form: 'recall' }, 'session-reference', 'session-reference', 'recall'],
    [{ kind: 'session-reference', form: 'recall', references: {} }, 'session-reference', 'session-reference', 'recall'],
    [{ kind: 'session-reference', form: 'recall', references: [null, 2, { label: '' }, { label: false }] }, 'session-reference', 'session-reference', 'recall'],
  ] as const) {
    const row = foldSource(source)
    assert.ok(row?.kind === 'system')
    assert.equal(row.label, expectedLabel)
    assert.equal(row.text, 'injected body')
    assert.equal(row.contextPresentation?.sourceKind, expectedKind)
    assert.equal(contextFormOf(row), source.form)
    assert.equal(contextPresentationKind(row), expectedRole)
  }

  const futureSource = { kind: 'agent-instructions', form: 'future-form-v9', changes: [{ path: 'AGENTS.md' }] }
  const a = foldSource(futureSource)
  const b = foldSource(futureSource)
  assert.ok(a !== undefined && b !== undefined)
  assert.equal(clusterAdjacentAmbientContext([a, b]).clusters.length, 0, 'producer kind cannot turn an unknown form into ambient Context')
})

test('the fold preserves the distinction between an omitted and an unreadable declared Context form', () => {
  for (const [source, form, declared] of [
    [{ kind: 'ptc-mode', form: 'future-custom' }, undefined, true],
    [{ kind: 'ptc-mode', form: 42 }, undefined, true],
    [{ kind: 'ptc-mode' }, undefined, undefined],
    [{ kind: 'ptc-mode', form: 'notice' }, 'notice', true],
  ] as const) {
    const row = foldSource(source)
    assert.ok(row?.kind === 'system')
    assert.equal(row.contextPresentation?.form, form)
    assert.equal(row.contextPresentation?.formDeclared, declared)
  }
})

// --- 4.2 legacy recall fallback -------------------------------------------

test('a legacy session-reference stays recall with a missing, matching or unknown form', () => {
  const cases: ReadonlyArray<readonly [string, unknown]> = [
    ['no form', { kind: 'session-reference', references: [{ label: 'prior work' }] }],
    ['form recall', { kind: 'session-reference', form: 'recall', references: [{ label: 'prior work' }] }],
    ['unknown form', { kind: 'session-reference', form: 'future-form-v9', references: [{ label: 'prior work' }] }],
  ]
  for (const [name, source] of cases) {
    const row = foldSource(source)
    assert.ok(row !== undefined, `${name}: folds`)
    assert.equal(isRecallContext(row), true, `${name}: recall role survives`)
    assert.equal(contextPresentationKind(row), 'recall', `${name}: presents as recall`)
    assert.equal(isAmbientContext(row), false, `${name}: never ambient`)
  }
})

// --- 4.4 malformed Notice --------------------------------------------------

function noticeFrom(source: unknown): SystemRow {
  const row = foldSource(source)
  assert.ok(row !== undefined && row.kind === 'system', 'fixture: notice folds')
  return row
}

test('a valid producer notice summary survives; missing/empty/non-string never fabricates one', () => {
  const valid = noticeFrom({ kind: 'subagent-settled', form: 'notice', summary: 'child completed', senderSessionId: 'child-9' })
  assert.equal(valid.summary, 'child completed')
  assert.equal(valid.contextPresentation?.form, 'notice')
  assert.equal(valid.contextPresentation?.senderSessionId, 'child-9')

  for (const source of [
    { kind: 'subagent-settled', form: 'notice' },
    { kind: 'subagent-settled', form: 'notice', summary: '' },
    { kind: 'subagent-settled', form: 'notice', summary: 42 },
  ]) {
    const row = noticeFrom(source)
    assert.equal(row.summary, undefined, 'an invalid summary is never invented')
    assert.equal(isNoticeContext(row), true, 'the row is still a standalone notice')
  }
})

test('a legacy >120-char notice summary is tolerated, not rejected', () => {
  const long = `background job finished: ${'detail '.repeat(30)}`
  assert.ok(long.length > 120)
  const row = noticeFrom({ kind: 'subagent-settled', form: 'notice', summary: long })
  assert.equal(row.summary, long)
  const rows = new NoticeContextRow({ message: row, expanded: false, expandHint: 'ctrl+o', iconStyle: 'emoji' }).render(80)
  assert.equal(rows.length > 1, true, 'the long summary wraps rather than being dropped')
})

test('a no-summary / malformed-payload notice renders its standalone header and never crashes', () => {
  // No producer label and no summary: the header degrades to the generic
  // "Notice" title with no fabricated preview.
  const bare = systemRow({ text: 'the only payload', contextPresentation: { form: 'notice', sourceKind: 'subagent-settled', role: 'inject' } })
  const collapsed = new NoticeContextRow({ message: bare, expanded: false, expandHint: 'ctrl+o', iconStyle: 'emoji' }).render(80)
  assert.equal(collapsed.length, 1, 'header only, no fabricated preview')
  assert.match(plain(collapsed[0]!), /Notice/)
  assert.ok(!plain(collapsed[0]!).includes('the only payload'), 'the payload is never used as the preview')

  for (const payload of ['<skill><broken>', '<?xml version="1.0"?><unclosed>', '\u0000\u0001 control bytes']) {
    const row: SystemRow = { ...bare, text: payload }
    assert.doesNotThrow(() =>
      new NoticeContextRow({ message: row, expanded: true, expandHint: 'ctrl+o', iconStyle: 'emoji' }).render(40))
  }
})

// --- 4.5 malformed Relay ---------------------------------------------------

test('a relay without a sender is readable and never invents an identity', () => {
  for (const source of [
    { kind: 'agent-message', form: 'relay' },
    { kind: 'agent-message', form: 'relay', senderSessionId: '' },
    { kind: 'agent-message', form: 'relay', senderSessionId: 9 },
  ]) {
    const row = foldSource(source)
    assert.ok(row !== undefined && row.kind === 'system', 'relay folds')
    assert.equal(row.contextPresentation?.senderSessionId, undefined, 'no sender is invented')
    assert.equal(isRelayContext(row), true)
    const rows = new RelayContextRow({
      message: row, expanded: false, expandHint: 'ctrl+o', iconStyle: 'emoji',
      geometry: { thresholdRows: 10, headRows: 4, tailRows: 3 },
    }).render(80)
    assert.match(plain(rows[0]!), /Agent message$/, 'the header degrades to a bare Agent message with no sender')
    assert.ok(rows.length >= 1)
  }
})

test('a long CJK/emoji relay body keeps the shared geometry and never exceeds the width', () => {
  const body = Array.from({ length: 30 }, (_, index) => `第${index}行中文内容与表情 🐋🐳 混排`).join(' ')
  const row = systemRow({
    text: body, label: 'agent-message', icon: 'context-generic',
    contextPresentation: { form: 'relay', sourceKind: 'agent-message', senderSessionId: 'child-2', role: 'inject' },
  })
  const geometry = { thresholdRows: 4, headRows: 3, tailRows: 4 }
  for (const width of [1, 2, 3, 8, 20, 40, 80]) {
    const rows = new RelayContextRow({ message: row, expanded: false, expandHint: 'ctrl+o', iconStyle: 'emoji', geometry }).render(width)
    for (const rendered of rows) {
      assert.ok(visibleWidth(rendered) <= width, `width ${width} overflowed: ${JSON.stringify(rendered)}`)
    }
  }
  const wide = new RelayContextRow({ message: row, expanded: false, expandHint: 'ctrl+o', iconStyle: 'emoji', geometry }).render(60)
  assert.ok(plain(wide[0]!).includes('to expand'), 'the long body is compacted behind the shared affordance')
  assert.ok(plain(wide.join(' ')).includes('第29行'), 'the shared geometry keeps the tail')
})

// --- 4.6 ambient labels ----------------------------------------------------

function ambientRow(turn: number, label: string | undefined, form: 'instructions' | 'catalog' | 'snapshot' = 'instructions'): SystemRow {
  return systemRow({
    turn,
    text: 'ambient body',
    ...label === undefined ? {} : { label },
    contextPresentation: { form, sourceKind: 'agent-instructions', role: 'inject' },
  })
}

test('cluster summaries compress labels across forms in first-seen order without dropping raw members', () => {
  const long = 'x'.repeat(500)
  const rows = [
    ambientRow(0, 'AGENTS.md'),
    ambientRow(0, undefined),
    ambientRow(0, 'skill catalog', 'catalog'),
    ambientRow(0, 'AGENTS.md', 'catalog'),
    ambientRow(0, '中文标签'),
    ambientRow(0, '🏷️ 标签'),
    ambientRow(0, 'AGENTS.md', 'snapshot'),
    ambientRow(0, ''),
    ambientRow(0, long),
  ]
  const { clusters } = clusterAdjacentAmbientContext(rows)
  assert.equal(clusters.length, 1)
  assert.deepEqual(contextClusterSummaryParts(clusters[0]!), ['AGENTS.md ×3', 'instructions ×2', 'skill catalog', '中文标签', '🏷️ 标签', long])
  assert.deepEqual(clusters[0]!.members, rows, 'label compression preserves every original member in order')
  assert.match(formatContextClusterHeader(clusters[0]!, false), /Context · 9 injections/)
})

// --- width / grapheme sweep for the standalone rows (Track E overlap) -------

test('standalone Context rows obey the width contract across the full sweep', () => {
  const notice = noticeFrom({ kind: 'subagent-settled', form: 'notice', summary: '完成 ✅ with a mixing of widths 🐋 and ASCII' })
  const relay = systemRow({
    text: 'relay body 中文 🐋 mixed with ascii and a combining accent e\u0301',
    contextPresentation: { form: 'relay', sourceKind: 'agent-message', senderSessionId: '会话-1', role: 'inject' },
  })
  const recall = systemRow({
    text: 'recall payload 中文 🐋', label: '标签 🏷️',
    contextPresentation: { form: 'recall', sourceKind: 'session-reference', role: 'recall' },
  })
  const geometry = { thresholdRows: 2, headRows: 1, tailRows: 1 }
  for (const width of [1, 2, 3, 4, 5, 8, 10, 20, 40, 80, 120]) {
    const batches: readonly string[][] = [
      new NoticeContextRow({ message: notice, expanded: false, expandHint: 'ctrl+o', iconStyle: 'emoji' }).render(width),
      new NoticeContextRow({ message: notice, expanded: true, expandHint: 'ctrl+o', iconStyle: 'emoji' }).render(width),
      new RelayContextRow({ message: relay, expanded: false, expandHint: 'ctrl+o', iconStyle: 'emoji', geometry }).render(width),
      new RelayContextRow({ message: relay, expanded: true, expandHint: 'ctrl+o', iconStyle: 'emoji', geometry }).render(width),
      new RecallContextRow({ message: recall, expanded: false, expandHint: 'ctrl+o', iconStyle: 'emoji' }).render(width),
      new RecallContextRow({ message: recall, expanded: true, expandHint: 'ctrl+o', iconStyle: 'emoji' }).render(width),
    ]
    for (const rows of batches) {
      for (const rendered of rows) {
        assert.ok(visibleWidth(rendered) <= width, `width ${width} overflowed: ${JSON.stringify(rendered)}`)
      }
    }
  }
})


/** Fold one injected-context source through the REAL next-step insert/claim
 * chain (the durable Working-delivery provenance path). */
function foldClaimedSource(source: unknown, text: string): TranscriptMessage | undefined {
  const message = { id: MessageId('claimed-ctx'), role: 'user', content: [{ type: 'text', text }], source }
  const folder = new TranscriptFolder()
  folder.apply([eventAt('turn/start', { turn: 0 }, 1000, 0)])
  folder.apply([eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [message] }, 1001, 1)])
  folder.apply([eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }, 1002, 2)])
  folder.apply([eventAt('user/message', message, 1003, 3)])
  return folder.messages().find(candidate => candidate.kind === 'system' && candidate.context === true)
}

test('same-turn delivery provenance is source-independent but Work carriage admits only the approved pairs', () => {
  const cases: ReadonlyArray<readonly [string, unknown, boolean]> = [
    ['tool-jobs notice', { kind: 'tool-jobs', form: 'notice', summary: 'job completed' }, true],
    ['agent-message relay', { kind: 'agent-message', form: 'relay', senderSessionId: 'child-1' }, true],
    ['subagent-settled notice', { kind: 'subagent-settled', form: 'notice', summary: 'settled', senderSessionId: 'child-1' }, true],
    ['repeat-tool-reminder notice', { kind: 'repeat-tool-reminder', form: 'notice', summary: 'read × 4' }, true],
    ['agent-message notice', { kind: 'agent-message', form: 'notice', senderSessionId: 'child-1' }, false],
    ['subagent-settled relay', { kind: 'subagent-settled', form: 'relay', summary: 'settled', senderSessionId: 'child-1' }, false],
    ['repeat-tool-reminder relay', { kind: 'repeat-tool-reminder', form: 'relay' }, false],
    ['repeat-tool-reminder without form', { kind: 'repeat-tool-reminder' }, false],
    ['plugin notice', { kind: 'plugin', form: 'notice', plugin: 'foreign' }, false],
    ['plugin relay', { kind: 'plugin', form: 'relay', plugin: 'foreign' }, false],
    ['tool-jobs relay', { kind: 'tool-jobs', form: 'relay' }, false],
    ['relay without sender', { kind: 'agent-message', form: 'relay' }, true],
    ['tool-goal notice', { kind: 'tool-goal', form: 'notice', summary: 'goal round complete' }, false],
    ['unknown future source', { kind: 'future-producer', form: 'notice' }, false],
    ['unknown future form', { kind: 'plugin', form: 'future-form', plugin: 'future' }, false],
  ]
  for (const [label, source, approved] of cases) {
    const row = foldClaimedSource(source, `${label} body`)
    assert.ok(row?.kind === 'system', label)
    assert.equal(row.contextPresentation?.sameTurnNextStep, true, label)
    assert.equal(row.text, `${label} body`, label)
    const thinking: TranscriptMessage = { kind: 'thinking', turn: 0, text: 'r', running: true }
    const tool: TranscriptMessage = { kind: 'tool', turn: 0, name: 'read', args: '{}', result: 'ok', status: 'ok' }
    const structure = projectTranscriptStructure([thinking, row, tool])
    assert.deepEqual(structure.map(block => block.kind), approved ? ['work'] : ['work', 'message', 'work'], label)
    if (approved) {
      assert.ok(structure[0]?.kind === 'work')
      assert.deepEqual(structure[0].span.members, [thinking, row, tool], label)
    } else {
      assert.ok(structure[1]?.kind === 'message')
      assert.equal(structure[1].message, row, label)
    }
  }
})

test('only the official full-drain claim shape proves same-turn delivery', () => {
  const noticeSource = { kind: 'tool-jobs', form: 'notice', summary: 'job completed' }
  const makeMessage = (id: string) => ({
    id: MessageId(id), role: 'user',
    content: [{ type: 'text', text: `${id} body` }],
    source: noticeSource,
  })

  // A partial next-step removal is NOT the official claim shape: it must not
  // authorize the removed identity even if the row materializes in this turn.
  const partial = makeMessage('partial-claim')
  const partialFolder = new TranscriptFolder()
  partialFolder.apply([eventAt('turn/start', { turn: 0 }, 1000, 0)])
  partialFolder.apply([eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [partial, makeMessage('partial-keep')] }, 1001, 1)])
  partialFolder.apply([eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }, 1002, 2)])
  partialFolder.apply([eventAt('user/message', partial, 1003, 3)])
  const partialRow = partialFolder.messages().find(message => message.kind === 'system')
  assert.ok(partialRow !== undefined && partialRow.kind === 'system')
  assert.equal(partialRow.contextPresentation?.sameTurnNextStep, undefined,
    'a partial (non-draining) removal is not a claim')

  // An out-of-range fragment cannot clamp onto real pending identities.
  const outOfRange = makeMessage('out-of-range-claim')
  const outOfRangeFolder = new TranscriptFolder()
  outOfRangeFolder.apply([eventAt('turn/start', { turn: 0 }, 1000, 0)])
  outOfRangeFolder.apply([eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [outOfRange] }, 1001, 1)])
  outOfRangeFolder.apply([eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 5, inserted: [] }, 1002, 2)])
  outOfRangeFolder.apply([eventAt('user/message', outOfRange, 1003, 3)])
  const outOfRangeRow = outOfRangeFolder.messages().find(message => message.kind === 'system')
  assert.ok(outOfRangeRow !== undefined && outOfRangeRow.kind === 'system')
  assert.equal(outOfRangeRow.contextPresentation?.sameTurnNextStep, undefined,
    'an out-of-range fragment discards proof instead of clamping')

  // A valid later insert/drain rebuilds the evidence from the real queue.
  const rebuilt = makeMessage('rebuilt-claim')
  outOfRangeFolder.apply([eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [rebuilt] }, 1004, 4)])
  outOfRangeFolder.apply([eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }, 1005, 5)])
  outOfRangeFolder.apply([eventAt('user/message', rebuilt, 1006, 6)])
  const rebuiltRow = outOfRangeFolder.messages().find(message => message.kind === 'system' && message.text.includes('rebuilt-claim'))
  assert.ok(rebuiltRow !== undefined && rebuiltRow.kind === 'system')
  assert.equal(rebuiltRow.contextPresentation?.sameTurnNextStep, true,
    'a later valid full drain proves delivery again')
})

test('a claimed identity omitted from its step is retired before a later same-turn append', () => {
  // Defensive log fixture (not a claim about the real upstream reusing an ID):
  // two identities are claimed by the official full drain. One is really
  // appended in this step; the other is omitted (e.g. middleware). At step/end
  // the omitted candidate must be retired, so a later step in the SAME still-open
  // Turn that appends that ID without a new inbox insert cannot inherit the
  // old delivery provenance.
  const source = { kind: 'tool-jobs', form: 'notice', summary: 'job completed' }
  const consumed = {
    id: MessageId('retired-consumed'), role: 'user',
    content: [{ type: 'text', text: 'consumed same-turn notice' }], source,
  }
  const retired = {
    id: MessageId('retired-omitted'), role: 'user',
    content: [{ type: 'text', text: 'omitted same-turn notice' }], source,
  }
  const folder = new TranscriptFolder()
  folder.apply([eventAt('turn/start', { turn: 0 }, 1000, 0)])
  folder.apply([eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [consumed, retired] }, 1001, 1)])
  folder.apply([eventAt('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 2, inserted: [] }, 1002, 2)])
  folder.apply([eventAt('step/start', { turn: 0, step: 0 }, 1003, 3)])
  folder.apply([eventAt('user/message', consumed, 1004, 4)])
  folder.apply([eventAt('step/end', { turn: 0, step: 0 }, 1005, 5)])
  folder.apply([eventAt('step/start', { turn: 0, step: 1 }, 1006, 6)])
  folder.apply([eventAt('user/message', retired, 1007, 7)])
  folder.apply([eventAt('turn/end', { turn: 0, reason: { kind: 'completed' } }, 1008, 8)])
  const rows = folder.messages().filter((message): message is SystemRow => message.kind === 'system')
  const consumedRow = rows.find(row => row.text.includes('consumed same-turn notice'))
  const retiredRow = rows.find(row => row.text.includes('omitted same-turn notice'))
  assert.ok(consumedRow !== undefined && retiredRow !== undefined,
    'both real user/message rows materialize as independent Context rows')
  assert.equal(consumedRow.contextPresentation?.sameTurnNextStep, true,
    'the identity really appended in its own step keeps the delivery flag')
  assert.equal(retiredRow.contextPresentation?.sameTurnNextStep, undefined,
    'step/end retires the claimed identity the step never appended')
  assert.equal(workContextCarriageOf(consumedRow, new Map()), 'thought',
    'the consumed row keeps the approved working carriage')
  assert.equal(workContextCarriageOf(retiredRow, new Map()), undefined,
    'the retired row stays an independent Context boundary')
})
