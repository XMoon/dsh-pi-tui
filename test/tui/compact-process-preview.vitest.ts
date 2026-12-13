/**
 * The shared compact process-preview authority (post-F6 plan §7/§8/§9 +
 * presentation-convergence addendum v2): Think latest-line selection, running right-edge
 * follow, Action status prefix + active PTC child suffix + width
 * degradation, the Preparing summary, Focus/Activity Think-slot
 * equivalence, the shared Action classifier matrix, latest-candidate
 * chronology, the synthetic Action labels and the bounded cache signature.
 * @module @xmoon76/dsh-pi-tui/compact-process-preview.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import {
  compactActionPresentation,
  compactActionSignature,
  compactActionSlotLine,
  compactPreparingSummary,
  compactSlotLine,
  compactThinkSlotLine,
} from '../../src/tui/components/transcript/compact-process-preview.ts'
import {
  compactActionStatParts,
  compactActionStatsOf,
  compactActionSourceOf,
  latestCompactAction,
} from '../../src/tui/transcript/process-summary.ts'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { compactWorkBody } from '../../src/tui/components/transcript/compact-work.ts'
import { focusCollapsedBody } from '../../src/tui/components/transcript/focus-activity.ts'
import type { TranscriptCommandMessage, TranscriptMessage, TranscriptToolMessage, TurnActivity } from '../../src/transcript.ts'

const WIDTH = 40

const think = (options: { text: string; running: boolean; width?: number }): string =>
  compactThinkSlotLine({ ...options, width: options.width ?? WIDTH })

/** A minimal genuine tool row (origin absent → one call by definition). */
function toolMessage(overrides: Partial<TranscriptToolMessage> = {}): TranscriptToolMessage {
  return {
    kind: 'tool',
    turn: 1,
    name: 'read',
    args: '{"file_path":"src/a.ts"}',
    result: 'ok',
    status: 'ok',
    ...overrides,
  }
}

/** A minimal real command row exactly as the fold produces it (post-PR166:
 * a turn-less `kind: 'command'` node, never a fake Tool). */
function commandMessage(): TranscriptCommandMessage {
  return {
    kind: 'command',
    commandId: CommandId('cmd-1'),
    seq: SessionSeq(1),
    time: 1_700_000_000_001,
    name: 'compact',
    args: null,
    outcome: { kind: 'success' },
  }
}

/** A minimal retry system row exactly as the fold produces it. */
function retryMessage(text = 'llm retry 2/6 in 3s — authentication failed'): Extract<TranscriptMessage, { kind: 'system' }> {
  return { kind: 'system', turn: 1, text, origin: 'llm-retry' }
}

test('Think: the latest non-empty line follows the running tail and the settled head', () => {
  const latest = `third conclusion ${'y'.repeat(60)}latest-token`
  const text = `first line\nsecond line\n${latest}\n`
  const running = think({ text, running: true })
  const settled = think({ text, running: false })
  assert.match(running, /latest-token/)
  assert.match(settled, /third conclusion/)
  assert.ok(!settled.includes('latest-token'))
  for (const line of [running, settled]) {
    assert.ok(!line.includes('first line') && !line.includes('second line'))
    assert.ok(visibleWidth(line) <= WIDTH)
  }
})

test('Think: a blank latest line falls back; an all-blank body has no fake placeholder', () => {
  const fallback = think({ text: 'real content\n\n', running: false })
  assert.ok(fallback.includes('real content'), `blank tail does not blank the row:\n${fallback}`)
  const blank = compactThinkSlotLine({ text: '\n \n\n', running: false, width: WIDTH })
  assert.equal(blank.trim(), 'Think:', `no fake placeholder content:\n${blank}`)
})

test('Think: CJK/wide content never wraps past the width', () => {
  const wide = '浏览器上下文的视口身份检查进行中'
  const line = compactThinkSlotLine({ text: `先前的推理\n${wide}${wide}`, running: true, width: 30 })
  assert.ok(visibleWidth(line) <= 30, `wide chars stay within the budget: ${visibleWidth(line)}`)
})

test('Action: status prefix + active-child suffix semantics', () => {
  // root running, no child → no prefix.
  const running = compactActionSlotLine({ display: 'Code program', rootName: 'code', width: WIDTH })
  assert.ok(running.startsWith('Action:'), 'running has no status prefix')
  assert.ok(running.includes('Code program'))
  // settled statuses keep their prefixes.
  assert.ok(compactActionSlotLine({ status: 'ok', display: 'Read a.ts', rootName: 'read', width: WIDTH }).includes('✓ Read a.ts'))
  assert.ok(compactActionSlotLine({ status: 'error', display: 'Read a.ts', rootName: 'read', width: WIDTH }).includes('✗ Read a.ts'))
  // one active child → `Bash running`.
  const one = compactActionSlotLine({ display: 'Code program', rootName: 'code', activeSubCalls: [{ name: 'bash', count: 1 }], width: WIDTH })
  assert.ok(one.includes('Bash running'), `one child:\n${one}`)
  // repeated same child type → `Bash ×2 running`.
  const repeated = compactActionSlotLine({ display: 'Code program', rootName: 'code', activeSubCalls: [{ name: 'bash', count: 2 }], width: WIDTH })
  assert.ok(repeated.includes('Bash ×2 running'), `repeated child:\n${repeated}`)
  // mixed types → first type + remaining count.
  const mixed = compactActionSlotLine({ display: 'Code program', rootName: 'code', activeSubCalls: [{ name: 'bash', count: 2 }, { name: 'read', count: 1 }], width: WIDTH })
  assert.ok(mixed.includes('Bash ×2 +1 running'), `mixed children:\n${mixed}`)
  // children settle → the suffix disappears.
  const settled = compactActionSlotLine({ status: 'ok', display: 'Code program', rootName: 'code', activeSubCalls: [], width: WIDTH })
  assert.ok(!settled.includes('running'), `no suffix after children settle:\n${settled}`)
})

test('Action: narrow width keeps the active suffix before the root description', () => {
  const display = 'Code a-very-long-program-description-that-would-never-fit'
  const narrow = compactActionSlotLine({
    display,
    rootName: 'bash',
    activeSubCalls: [{ name: 'bash', count: 1 }],
    width: 30,
  })
  assert.ok(narrow.includes('Bash running'), `the active state survives degradation:\n${narrow}`)
  assert.ok(!narrow.includes(display), 'the long root description is degraded first')
  assert.ok(visibleWidth(narrow) <= 30, `no wrap:\n${narrow}`)
  const floor = compactActionSlotLine({ display, rootName: 'bash', activeSubCalls: [{ name: 'bash', count: 1 }], width: 10 })
  assert.ok(!floor.includes('running'), `below identity+suffix even the suffix yields:\n${floor}`)
})

test('Preparing: one shared summary authority', () => {
  assert.equal(compactPreparingSummary([]), undefined)
  assert.equal(compactPreparingSummary([{ index: 1, name: 'bash' }]), 'Preparing Bash…')
  assert.equal(compactPreparingSummary([{ index: 0 }, { index: 1, name: 'bash' }]), 'Preparing Bash +1')
  assert.equal(compactPreparingSummary([{ index: 0, name: 'unknown-tool' }, { index: 1, name: 'bash' }]), 'Preparing Bash +1')
})

test('Focus and Activity produce equivalent Think preview semantics', () => {
  const text = 'first line\nsecond line streaming tail'
  const activity = {
    think: { text, running: true },
  } as unknown as TurnActivity
  const action = compactActionPresentation({ kind: 'tool', message: toolMessage({ name: 'code', args: '{}', status: 'running' }) })
  const focusLines = focusCollapsedBody(activity, WIDTH, action)
  assert.ok(focusLines.length >= 2, `Focus renders the Think and Action slots:\n${focusLines.join('\n')}`)
  const workLines = compactWorkBody({ think: { text, running: true }, actionStats: { total: 1, types: new Map([['code', 1]]) } }, WIDTH, action)
  assert.deepEqual(focusLines.slice(0, 2), workLines, 'both actual collapsed bodies expose the same Think and Action')
  assert.match(workLines[0]!, /streaming tail/)
  assert.match(workLines[1]!, /Action:/)
})

test('compactSlotLine keeps first-line normalization for non-Think slots', () => {
  const line = compactSlotLine('Action:', 'first\nsecond', WIDTH)
  assert.ok(line.includes('first'))
  assert.ok(!line.includes('second'), 'non-Think slots never smuggle later lines')
})

// ── Shared Action classifier matrix (addendum v2 §46) ────────────

test('Action classification distinguishes counted calls, retry, orphan evidence and non-Action rows', () => {
  const sources: [TranscriptMessage, string | undefined][] = [
    [toolMessage(), 'tool'],
    [toolMessage({ callCount: 3 }), 'tool'],
    [toolMessage({ name: 'subagent', args: JSON.stringify({ label: 'scout' }) }), 'tool'],
    [retryMessage(), 'retry'],
    [toolMessage({ callCount: 0, args: '' }), 'orphan-tool-result'],
    [commandMessage(), undefined],
    [{ ...commandMessage(), outcome: null }, undefined],
    [toolMessage({ origin: 'tool-not-started', callCount: 0, args: '' }), undefined],
    [toolMessage({ origin: 'turn-error' }), undefined],
    [{ kind: 'thinking', turn: 1, text: 'reasoning' }, undefined],
    [{ kind: 'system', turn: 1, text: 'reminder', context: true }, undefined],
    [{ kind: 'system', turn: 1, text: 'max tokens reached', origin: 'turn-max-tokens' }, undefined],
    [{ kind: 'assistant', turn: 1, text: 'narration' }, undefined],
    [{ kind: 'user', turn: 1, text: 'hi' }, undefined],
    [{ kind: 'compaction', turn: 1, text: 'summary', items: 1, tokens: 1 }, undefined],
    [toolMessage({ name: 'ask_user_question', status: 'running' }), undefined],
    [toolMessage({ name: 'exit_plan_mode', status: 'ok' }), undefined],
  ]
  for (const [message, kind] of sources) assert.equal(compactActionSourceOf(message)?.kind, kind, JSON.stringify(message))
  const stats = compactActionStatsOf(sources.map(([message]) => message))
  assert.equal(stats.total, 6)
  assert.deepEqual([...stats.types], [['read', 4], ['subagent', 1], ['retry', 1]])
})

test('latest-selection: chronology owns selection, no type priority', () => {
  const messages: TranscriptMessage[] = [
    toolMessage({ name: 'read' }),
    retryMessage(),
    // A real command row in the same stream is skipped: it is turn-less
    // control evidence, not a candidate.
    commandMessage(),
  ]
  assert.equal(latestCompactAction(messages)?.message, messages[1])
  assert.equal(latestCompactAction([retryMessage(), messages[0]!])?.message, messages[0])
  // A stream holding ONLY a command row has no candidate at all…
  assert.equal(latestCompactAction([commandMessage()]), undefined)
  // …and neither does one holding only a descriptor-less child log (a
  // subagent/descriptor materializes no row to feed here at all).
  // No eligible evidence -> undefined.
  assert.equal(latestCompactAction([{ kind: 'thinking', turn: 1, text: 'reasoning' }]), undefined)
  assert.equal(latestCompactAction([]), undefined)
})

// ── Shared Action presentations (addendum v2 §11) ─────────────────

test('presentation: genuine tool keeps presenter-first display and PTC suffix facts', () => {
  const message = toolMessage({ name: 'read', status: 'running' })
  const presentation = compactActionPresentation({ kind: 'tool', message })
  assert.equal(presentation.status, undefined, 'a running tool carries no prefix')
  assert.ok(presentation.display.includes('src/a.ts'), `fallback display renders the args:\n${presentation.display}`)
  assert.equal(presentation.rootName, 'read')
  const settled = compactActionPresentation({ kind: 'tool', message: toolMessage({ status: 'error' }) })
  assert.equal(settled.status, 'error')
})

test('presentation: retry transforms the known producer label only', () => {
  const presentation = compactActionPresentation({ kind: 'retry', message: retryMessage() })
  assert.equal(presentation.status, undefined)
  assert.equal(presentation.display, 'Retry 2/6 in 3s · authentication failed')
  assert.equal(
    compactActionPresentation({ kind: 'retry', message: retryMessage('llm retry 4 in 9s — provider unavailable') }).display,
    'Retry 4 in 9s · provider unavailable',
  )
  // An upstream format change renders verbatim instead of being parsed.
  assert.equal(
    compactActionPresentation({ kind: 'retry', message: retryMessage('retry scheduled soon') }).display,
    'retry scheduled soon',
  )
})

test('presentation: orphan result renders the honest diagnostic', () => {
  assert.equal(
    compactActionPresentation({ kind: 'orphan-tool-result', message: toolMessage({ name: 'read', callCount: 0 }) }).display,
    'Unpaired Read result',
  )
  assert.equal(
    compactActionPresentation({ kind: 'orphan-tool-result', message: toolMessage({ name: '', callCount: 0 }) }).display,
    'Unpaired tool result',
  )
})

test('signature: bounded cache identity separates synthetic Action changes', () => {
  const base = compactActionPresentation({ kind: 'retry', message: retryMessage('llm retry 1 in 2s — alpha') })
  const same = compactActionPresentation({ kind: 'retry', message: retryMessage('llm retry 1 in 2s — alpha') })
  assert.equal(compactActionSignature(base), compactActionSignature(same))
  const changed = compactActionPresentation({ kind: 'retry', message: retryMessage('llm retry 1 in 2s — beta') })
  assert.notEqual(compactActionSignature(base), compactActionSignature(changed))
  assert.notEqual(compactActionSignature(base), compactActionSignature(undefined))
  const ptc = compactActionPresentation({
    kind: 'tool',
    message: toolMessage({ name: 'code', status: 'running' }),
  })
  const ptcSame = compactActionPresentation({
    kind: 'tool',
    message: toolMessage({ name: 'code', status: 'running' }),
  })
  assert.equal(compactActionSignature(ptc), compactActionSignature(ptcSame))
})

// ── ActionStats matrix (addendum v2 §47) ───────────────────────────────────

test('action stats: cardinality per source kind (v2 §47 example)', () => {
  const stats = compactActionStatsOf([
    toolMessage({ name: 'read', callCount: 2 }),
    toolMessage({ name: 'bash' }),
    retryMessage(),
    commandMessage(),
  ])
  assert.equal(stats.total, 4, 'a command row contributes nothing')
  assert.deepEqual(
    [...stats.types.entries()].sort(),
    [['bash', 1], ['read', 2], ['retry', 1]].sort(),
  )
})

test('action stats: subtype parts keep the shared sort/cap and +N counts kinds', () => {
  const stats = compactActionStatsOf([
    toolMessage({ name: 'read', callCount: 3 }),
    toolMessage({ name: 'bash', callCount: 2 }),
    retryMessage(),
    commandMessage(),
  ])
  assert.deepEqual(compactActionStatParts(stats), ['6 actions', 'read ×3', 'bash ×2', 'retry ×1'],
    'a command row contributes nothing')
})

test('action stats: a low-frequency send_message leads without changing total, counts or the cap', () => {
  const stats = compactActionStatsOf([
    toolMessage({ name: 'bash', callCount: 30 }),
    toolMessage({ name: 'read', callCount: 5 }),
    toolMessage({ name: 'edit' }),
    toolMessage({ name: 'send_message' }),
  ])
  assert.equal(stats.total, 37, 'the visual priority never changes the counted actions')
  assert.equal(stats.types.get('send_message'), 1, 'the subtype count is unchanged')
  assert.deepEqual(compactActionStatParts(stats),
    ['37 actions', 'send_message ×1', 'bash ×30', 'read ×5', '+1'],
    'send_message leads; the remaining keep count-desc/name-asc and +N counts the other subtypes')
  // The cap still shows three subtype names: send_message plus the two
  // highest-count others, never a fourth.
  // Only ordinary tools: identical to the historical order and output.
  const plain = compactActionStatsOf([
    toolMessage({ name: 'bash', callCount: 30 }),
    toolMessage({ name: 'read', callCount: 5 }),
    toolMessage({ name: 'edit' }),
  ])
  assert.deepEqual(compactActionStatParts(plain), ['36 actions', 'bash ×30', 'read ×5', 'edit ×1'])
})

test('signature: an over-cap display stays bounded AND sensitive past the cap', () => {
  const failure = 'x'.repeat(200)
  const tailA = compactActionPresentation({
    kind: 'retry',
    message: retryMessage(`llm retry 2/6 in 3s — ${failure}-TAIL-A`),
  })
  const tailB = compactActionPresentation({
    kind: 'retry',
    message: retryMessage(`llm retry 2/6 in 3s — ${failure}-TAIL-B`),
  })
  assert.ok(tailA.display.startsWith('Retry 2/6 in 3s · '), 'fixture: the producer-shaped retry is transformed')
  assert.ok(tailA.display.length > 120, 'fixture: the display is over the signature cap')
  // A change AFTER the cap with the SAME total length must still invalidate —
  // a truncated prefix would silently collide here.
  assert.equal(tailA.display.length, tailB.display.length, 'fixture: same length')
  assert.notEqual(compactActionSignature(tailA), compactActionSignature(tailB),
    'a tail-only change past the cap must repaint')
  // The signature itself stays bounded (digest, not the raw long display).
  assert.ok(compactActionSignature(tailA).length < 200, `signature stays bounded: ${compactActionSignature(tailA).length}`)
})
