/**
 * Supporting composition-unit tests (no L1–L6 level) for the Remote
 * session-facts composition (M3-4 PR4 Step 3 / plan §3.3/§3.4/§3.6, TPS plan
 * PR-2 §5.3): whole-log totals from the official projections, the measured
 * performance facts from THIS Session's Host `piTuiPerformance` projection
 * (never the bounded window, never `loadOlder()`), bounded loadOlder paging
 * for lastAssistantText only, the currentness fence, and the
 * undefined-vs-empty-text distinction.
 * @module @xmoon76/dsh-pi-tui/remote-session-facts-compose.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  composeRemoteLastAssistantText,
  composeRemoteSessionStats,
} from '../../src/app/remote/session-facts-compose.ts'
import type { PresentationReadSnapshot } from '../../src/runtime/presentation-read-port.ts'

function assistantMessage(seq: number, text: string) {
  return {
    type: 'assistant/message',
    seq,
    time: 1_700_000_000_000 + seq,
    data: { message: { content: text === '' ? [] : [{ type: 'text', text }] } },
  }
}

function assistantToolUse(seq: number) {
  return {
    type: 'assistant/message',
    seq,
    time: 1_700_000_000_000 + seq,
    data: { message: { content: [{ type: 'tool_use', id: `tool-${seq}`, name: 'read', input: {} }] } },
  }
}

test('stats: authoritative projection groups retain their measured totals', async () => {
  const stats = await composeRemoteSessionStats({
    sessionId: 's',
    fence: { isCurrent: () => true },
    facts: {
      sessionStats: { turns: 3, steps: 9, llmMs: 12_000 },
      usage: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 30, cacheWriteTokens: 20 },
      contextWindow: 128_000,
      // The measured performance facts ride the SAME facts object: THIS
      // Session's own Host `piTuiPerformance` projection.
      performance: {
        recent: { outputTokens: 100, modelMs: 1000, samples: 1, firstTokenMs: 500, firstTokenSamples: 1 },
        all: { outputTokens: 100, modelMs: 1000, samples: 1 },
      },
    },
  })
  assert.ok(stats !== undefined)
  assert.deepEqual(stats.lifetime, { turns: 3, steps: 9, llmMs: 12_000 },
    'the lifetime group is projection-backed (§1B-2 facts shape)')
  assert.deepEqual(stats.tokens, { input: 100, output: 50, cacheRead: 30, cacheWrite: 20, cacheHitPct: 20 },
    'the tokens group is projection-backed (billed 150; cacheHit 30/150 = 20%)')
  assert.equal(stats.contextWindow, 128_000)
  assert.deepEqual(stats.recent, { firstTokenMsAvg: 500, tokensPerSec: 100 },
    'the recent group is the Host projection derivation (500ms TTFB, 100 tok/s)')
  assert.deepEqual(stats.sessionPerformance, { tokensPerSec: 100 }, 'the All group is the Host projection derivation')
})

test('stats: a superseded transport never commits (undefined)', async () => {
  const stale = await composeRemoteSessionStats({
    sessionId: 's',
    // A replaced Connection/binding drops at the fence, never a partial figure.
    fence: { isCurrent: () => false },
    facts: { sessionStats: { turns: 1, steps: 1, llmMs: 0 }, usage: undefined, contextWindow: undefined, performance: undefined },
  })
  assert.equal(stale, undefined, 'a replaced Connection/binding settles as superseded')

  // Retirement is structural, not a counter: the input carries NO reader
  // capability at all, so a bounded page cannot influence a performance fact
  // even by accident — the composition answers from the passed-in Host facts
  // alone (there is no reader to call, and the retired source path is gone).
  const current = await composeRemoteSessionStats({
    sessionId: 's',
    fence: { isCurrent: () => true },
    facts: {
      sessionStats: { turns: 1, steps: 1, llmMs: 0 },
      usage: undefined,
      contextWindow: undefined,
      performance: {
        recent: { outputTokens: 30, modelMs: 1000, samples: 1, firstTokenMs: 0, firstTokenSamples: 1 },
        all: { outputTokens: 30, modelMs: 1000, samples: 1 },
      },
    },
  })
  assert.deepEqual(current?.recent, { firstTokenMsAvg: 0, tokensPerSec: 30 },
    'the Host projection alone answers (a measured 0 TTFB stays a visible zero)')
})

test('lastAssistantText: newest message inside the window returns verbatim', async () => {
  const window: PresentationReadSnapshot = {
    sessionId: 's',
    durableEvents: [
      assistantMessage(0, 'older reply'),
      assistantMessage(1, 'newest reply'),
    ] as never,
    liveInputs: [], revision: 1, coverage: 'bounded', hasMore: true, loadingOlder: false, openState: 'open',
  }
  const text = await composeRemoteLastAssistantText({
    sessionId: 's',
    reader: { read: async () => window, loadOlder: async () => assert.fail('a present reply must not page') },
    fence: { isCurrent: () => true },
  })
  assert.equal(text, 'newest reply')
})

test('lastAssistantText: a message older than the window pages loadOlder exactly to it', async () => {
  const olderPage: PresentationReadSnapshot = {
    sessionId: 's',
    durableEvents: [
      assistantMessage(0, 'ancient reply'),
      { type: 'turn/start', seq: 1, time: 1, data: { turn: 9 } },
    ] as never,
    liveInputs: [], revision: 1, coverage: 'bounded', hasMore: false, loadingOlder: false, openState: 'open',
  }
  const freshPage: PresentationReadSnapshot = {
    sessionId: 's', durableEvents: [] as never, liveInputs: [], revision: 2,
    coverage: 'bounded', hasMore: true, loadingOlder: false, openState: 'open',
  }
  let loadOlderCalls = 0
  const text = await composeRemoteLastAssistantText({
    sessionId: 's',
    reader: {
      read: async () => freshPage,
      loadOlder: async () => { loadOlderCalls += 1; return olderPage },
    },
    fence: { isCurrent: () => true },
  })
  assert.equal(text, 'ancient reply')
  assert.equal(loadOlderCalls, 1)
})

test('lastAssistantText: history start reached with no assistant message is undefined; empty text stays empty-string', async () => {
  const noAssistant: PresentationReadSnapshot = {
    sessionId: 's', durableEvents: [] as never, liveInputs: [], revision: 1,
    coverage: 'full', hasMore: false, loadingOlder: false, openState: 'open',
  }
  assert.equal(await composeRemoteLastAssistantText({
    sessionId: 's',
    reader: { read: async () => noAssistant, loadOlder: async () => noAssistant },
    fence: { isCurrent: () => true },
  }), undefined, 'undefined = no assistant message yet')

  const emptyText: PresentationReadSnapshot = {
    sessionId: 's',
    durableEvents: [assistantMessage(0, '')] as never,
    liveInputs: [], revision: 1, coverage: 'full', hasMore: false, loadingOlder: false, openState: 'open',
  }
  assert.equal(await composeRemoteLastAssistantText({
    sessionId: 's',
    reader: { read: async () => emptyText, loadOlder: async () => emptyText },
    fence: { isCurrent: () => true },
  }), '', "'' = the message carries no text")
})

test('lastAssistantText: a superseded paging result is dropped (undefined)', async () => {
  let current = true
  let pagingCalls = 0
  const page: PresentationReadSnapshot = {
    sessionId: 's', durableEvents: [] as never, liveInputs: [], revision: 1,
    coverage: 'bounded', hasMore: true, loadingOlder: false, openState: 'open',
  }
  const older: PresentationReadSnapshot = {
    sessionId: 's',
    durableEvents: [assistantMessage(0, 'stale page reply')] as never,
    liveInputs: [], revision: 1, coverage: 'bounded', hasMore: false, loadingOlder: false, openState: 'open',
  }
  const text = await composeRemoteLastAssistantText({
    sessionId: 's',
    reader: {
      read: async () => page,
      loadOlder: async () => { pagingCalls += 1; current = false; return older },
    },
    // The transport flips DURING the loadOlder await: the fence check after
    // the page settles must drop the paged result.
    fence: { isCurrent: () => current },
  })
  assert.equal(pagingCalls, 1, 'the paging request must actually dispatch before supersession')
  assert.equal(text, undefined, 'a stale paging settle never presents its page')
})

test('lastAssistantText: offset skips empty assistant messages and selects the Nth-newest text', async () => {
  const window: PresentationReadSnapshot = {
    sessionId: 's',
    durableEvents: [
      assistantMessage(0, 'third reply'),
      assistantToolUse(1),
      assistantMessage(2, 'second reply'),
      assistantToolUse(3),
      assistantMessage(4, 'newest reply'),
      assistantToolUse(5),
    ] as never,
    liveInputs: [], revision: 1, coverage: 'full', hasMore: true, loadingOlder: false, openState: 'open',
  }
  const reader = {
    read: async () => window,
    loadOlder: async () => assert.fail('a full coverage window must not page'),
  }
  const fence = { isCurrent: () => true }
  for (const [offset, expected] of [[1, 'newest reply'], [2, 'second reply'], [3, 'third reply'], [4, undefined]] as const) {
    assert.equal(
      await composeRemoteLastAssistantText({ sessionId: 's', reader, fence, offset }),
      expected,
      `offset ${offset} selects its non-empty reply`,
    )
  }
  assert.equal(await composeRemoteLastAssistantText({ sessionId: 's', reader, fence, offset: 0 }), undefined)
})

test('lastAssistantText: offset 2 pages loadOlder across a cumulative window boundary', async () => {
  const initialEvents = [assistantMessage(10, 'newest reply'), assistantToolUse(11)]
  const freshPage: PresentationReadSnapshot = {
    sessionId: 's', durableEvents: initialEvents as never, liveInputs: [], revision: 2,
    coverage: 'bounded', hasMore: true, loadingOlder: false, openState: 'open',
  }
  const olderPage: PresentationReadSnapshot = {
    sessionId: 's',
    durableEvents: [
      assistantMessage(8, 'second reply'),
      assistantToolUse(9),
      ...initialEvents,
    ] as never,
    liveInputs: [], revision: 2, coverage: 'bounded', hasMore: false, loadingOlder: false, openState: 'open',
  }
  let loadOlderCalls = 0
  const text = await composeRemoteLastAssistantText({
    sessionId: 's',
    reader: {
      read: async () => freshPage,
      loadOlder: async () => { loadOlderCalls += 1; return olderPage },
    },
    fence: { isCurrent: () => true },
    offset: 2,
  })
  assert.equal(text, 'second reply')
  assert.equal(loadOlderCalls, 1)
})

test('lastAssistantText: loadOlder without window growth stops instead of looping', async () => {
  const page: PresentationReadSnapshot = {
    sessionId: 's',
    durableEvents: [assistantMessage(1, 'newest reply')] as never,
    liveInputs: [], revision: 1, coverage: 'bounded', hasMore: true, loadingOlder: false, openState: 'open',
  }
  let loadOlderCalls = 0
  const text = await composeRemoteLastAssistantText({
    sessionId: 's',
    reader: {
      read: async () => page,
      loadOlder: async () => { loadOlderCalls += 1; return page },
    },
    fence: { isCurrent: () => true },
    offset: 2,
  })
  assert.equal(text, undefined)
  assert.equal(loadOlderCalls, 1, 'a non-growing page terminates after one loadOlder')
})

/* ── PR5 v2 §1B-2: unknown stays unknown (never `?? 0`) ─────────────────── */

test('absent projections stay absent groups never fabricated zeros', async () => {
  const facts = await composeRemoteSessionStats({
    sessionId: 's',
    fence: { isCurrent: () => true },
    facts: { sessionStats: undefined, usage: undefined, contextWindow: undefined, performance: undefined },
  })
  assert.ok(facts !== undefined)
  assert.equal(facts.lifetime, undefined, 'an absent sessionStats projection keeps the lifetime group ABSENT (never t0/s0/LLM 0s)')
  assert.equal(facts.tokens, undefined, 'an absent tokenUsage projection keeps the tokens group ABSENT (never ↑0 ↓0)')
  assert.equal(facts.recent, undefined,
    'an absent Host projection keeps the recent group ABSENT (a bounded window can no longer stand in)')
  assert.equal(facts.sessionPerformance, undefined, 'an absent Host projection keeps the All group ABSENT')
})

test('a present Host projection renders its measured zero; a sample-less scope stays ABSENT', async () => {
  const facts = await composeRemoteSessionStats({
    sessionId: 's',
    fence: { isCurrent: () => true },
    facts: {
      sessionStats: { turns: 0, steps: 0, llmMs: 0 },
      usage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      contextWindow: undefined,
      // ONE measured first-token sample at 0 ms, but NO eligible TPS sample.
      performance: {
        recent: { outputTokens: 0, modelMs: 0, samples: 0, firstTokenMs: 0, firstTokenSamples: 1 },
        all: { outputTokens: 0, modelMs: 0, samples: 0 },
      },
    },
  })
  assert.ok(facts !== undefined)
  assert.deepEqual(facts!.lifetime, { turns: 0, steps: 0, llmMs: 0 }, 'a present zero projection renders a KNOWN zero')
  assert.ok(facts!.tokens !== undefined && facts!.tokens.input === 0 && facts!.tokens.output === 0,
    'a present zero usage renders a KNOWN zero token group')
  assert.deepEqual(facts!.recent, { firstTokenMsAvg: 0 },
    'a measured 0ms TTFB is a visible zero; the sample-less rate fields stay ABSENT, never 0')
  assert.equal(facts!.sessionPerformance, undefined, 'a sample-less All scope answers nothing')
})

test('lastAssistantText: Remote keeps the official marker bytes (no Direct display-copy rewrite)', async () => {
  const ref = `sv2_${'a'.repeat(20)}`
  const body = `Before.\n\n[dsh-visual-${ref}]: <#>\n\nAfter.`
  const window: PresentationReadSnapshot = {
    sessionId: 's',
    durableEvents: [
      // The Remote window may carry the durable publication evidence, but this
      // PR deliberately declares no Remote Chart/SVG publication qualification:
      // the Remote composer has no Direct Folder/publication seam, so the
      // official window text must stay byte-exact.
      { type: 'tool/call', seq: 0, time: 1, data: { turn: 1, step: 1, callId: 'p', name: 'present_visual', arguments: '{"visuals":[]}' } },
      assistantMessage(1, body),
    ] as never,
    liveInputs: [], revision: 1, coverage: 'bounded', hasMore: false, loadingOlder: false, openState: 'open',
  }
  const text = await composeRemoteLastAssistantText({
    sessionId: 's',
    reader: { read: async () => window, loadOlder: async () => assert.fail('a present reply must not page') },
    fence: { isCurrent: () => true },
  })
  assert.equal(text, body, 'the Remote last-assistant read is not the Direct display projection')
})
