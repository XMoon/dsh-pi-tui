/** Native Footer configuration through the persisted settings parser and real SDK node projection. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Node } from '@stencil-hq/tern'
import type { StatusSnapshot } from '../../src/domain/status/types.ts'
import { emptyStatusSnapshot } from '../../src/domain/status/types.ts'
import {
  compileNativeFooterPresentation,
  nativeStatuslineRows,
  type NativeFooterPresentation,
} from '../../src/tui/tsp/statusline-view.ts'
import { resolveTspNativeFooterConfig, TSP_FOOTER_NOTICES } from '../../src/domain/footer/tsp-native-config.ts'
import { parseFooterCustomItems } from '../../src/domain/footer/custom-items.ts'

function props(node: Node): Record<string, unknown> {
  return node.props as Record<string, unknown>
}

function children(node: Node): readonly Node[] {
  return node.children
}

const READY = 'ready'

function presentation(input: {
  doc: { footer: string; footerFallbackMode?: unknown; footerLayout?: unknown }
  userItems?: readonly unknown[]
}): NativeFooterPresentation {
  return compileNativeFooterPresentation(resolveTspNativeFooterConfig({
    doc: input.doc,
    readiness: READY,
    userItems: parseFooterCustomItems(input.userItems),
  }))
}

/** A snapshot with the facts needed by the configured placements. */
function fullSnapshot(): StatusSnapshot {
  const base = emptyStatusSnapshot()
  return {
    ...base,
    access: { permissionPreset: { id: 'workspace-write' } },
    workspace: { cwd: '/workspaces/dsh-pi-tui', branch: 'main' },
    collaboration: { plan: { effective: true } },
    composition: { model: { provider: 'deepseek', id: 'luna-fast', reasoningEffort: 'high' } },
    activity: {
      ...base.activity,
      busy: true,
      phase: 'working',
      taskCount: 2,
      taskTotalCount: 3,
      childAgentCount: 1,
      childAgentTotalCount: 2,
      failedTaskCount: 0,
    },
    usage: {
      ...base.usage,
      tokens: { input: 114_000_000, output: 54_000, cacheRead: 0, cacheWrite: 0 },
      context: { usedTokens: 720_000, windowTokens: 1_000_000, percent: 72 },
      performance: { ...base.usage.performance, firstTokenMs: 2600, tokensPerSec: 116, sessionTokensPerSec: 44 },
    },
  } as unknown as StatusSnapshot
}

// ── Compact: the fixed single row ───────────────────────────────────────────

test('compact paints EXACTLY one row with the fixed plan order and priorities', () => {
  const rows = nativeStatuslineRows(fullSnapshot(), presentation({ doc: { footer: 'compact' } }))
  assert.equal(rows.length, 1, 'one row only')
  assert.equal(props(rows[0]!).key, 'status-row-1')
  const segs = children(rows[0]!)
  assert.deepEqual(segs.map(seg => props(seg).key), [
    'status-r1-permission',
    'status-r1-cwd',
    'status-r1-git',
    'status-r1-run',
    'status-r1-plan',
    'status-r1-attention',
    'status-r1-context',
  ], 'the compact preset order')
  assert.deepEqual(segs.map(seg => props(seg).priority), [95, 50, 30, 105, 100, 110, 109],
    'attention/context outrank the environment facts in a narrow pane')
  assert.deepEqual(segs.map(seg => props(seg).side), [undefined, undefined, undefined, undefined, 'right', 'right', 'right'])
  assert.ok(!segs.some(seg => String(props(seg).key as string).includes('tokens')), 'no statistics row is fabricated')
  assert.ok(!segs.some(seg => String(props(seg).text as string).includes('luna')), 'no Model is injected into compact')
})

test('compact with no facts paints nothing at all', () => {
  const bare = emptyStatusSnapshot()
  const rows = nativeStatuslineRows({ ...bare, usage: { ...bare.usage, tokens: undefined } } as unknown as StatusSnapshot,
    presentation({ doc: { footer: 'compact' } }))
  assert.equal(rows.length, 0, 'an idle fact-less subject paints no row and no zero')
})

// ── Custom: placements, duplicates, model, tone, prefix/suffix, importance ──

test('custom walks the persisted placements in order with the right side and keys', () => {
  const layout = {
    schemaVersion: 1,
    rows: [
      {
        left: [{ id: 'model', format: 'compact', importance: 90 }, { id: 'git-branch', format: 'label', prefix: 'branch:', importance: 20 }],
        right: [{ id: 'context', format: 'percent', importance: 100 }],
      },
      {
        left: [{ id: 'performance', format: 'latency', importance: 40 }, { id: 'performance', format: 'speed-both', importance: 45 }],
        right: [],
      },
    ],
  }
  const rows = nativeStatuslineRows(fullSnapshot(), presentation({ doc: { footer: 'custom', footerLayout: layout } }))
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map(row => props(row).key), ['status-row-1', 'status-row-2'])
  const rowOne = children(rows[0]!)
  assert.deepEqual(rowOne.map(seg => props(seg).key), ['footer-r1-l0', 'footer-r1-l1', 'footer-r1-r0'],
    'each configured placement has its own identity')
  assert.deepEqual(rowOne.map(seg => props(seg).side), [undefined, undefined, 'right'])
  assert.deepEqual(rowOne.map(seg => props(seg).priority), [90, 20, 100], 'the user importance wins over any default')
  const texts = rowOne.map(seg => String(props(seg).text))
  assert.ok(texts[0]!.includes('luna-fast'), `the explicit model renders: ${texts.join(' | ')}`)
  assert.ok(texts[1]!.startsWith('branch:'), `the user prefix decorates a real rendering: ${texts[1]}`)
  assert.ok(texts[1]!.includes('main'))
  assert.ok(texts[2]!.includes('72%'))
  const rowTwo = children(rows[1]!)
  assert.deepEqual(rowTwo.map(seg => props(seg).key), ['footer-r2-l0', 'footer-r2-l1'])
  assert.ok(String(props(rowTwo[0]!).text).includes('TTFB'), 'the latency placement')
  assert.match(String(props(rowTwo[1]!).text), /R5 116.*All 44/, 'the separate speed placement preserves both scopes')
})

test('an explicit custom tone overrides the item tone; absent keeps the item tone', () => {
  const layout = {
    schemaVersion: 1,
    rows: [{ left: [{ id: 'context', tone: 'warning' as const }, { id: 'git-branch' }], right: [] }],
  }
  const rows = nativeStatuslineRows(fullSnapshot(), presentation({ doc: { footer: 'custom', footerLayout: layout } }))
  const segs = children(rows[0]!)
  assert.equal(props(segs[0]!).tone, 'warning', 'the explicit placement tone wins')
  assert.equal(String(props(segs[0]!).text as string).includes('72%'), true, 'the tone override does not change the fact text')
})

test('an explicit palette-only tone (no Tern counterpart) RESETS the item tone instead of falling back', () => {
  // `token-usage` emits `success`; `text`/`primary` are PiTui palette tokens
  // with no negotiated Tern tone. An explicit override to one of them must
  // leave the seg UNTONED (the client's own text styling) — the item's
  // original `success` may not survive the override.
  const layout = {
    schemaVersion: 1,
    rows: [{
      left: [
        { id: 'token-usage', format: 'pi', tone: 'text' as const },
        { id: 'git-branch', tone: 'primary' as const },
      ],
      right: [],
    }],
  }
  const rows = nativeStatuslineRows(fullSnapshot(), presentation({ doc: { footer: 'custom', footerLayout: layout } }))
  const segs = children(rows[0]!)
  assert.equal(props(segs[0]!).tone, undefined, 'tone:text resets the token-usage success tone (no fallback)')
  assert.equal(props(segs[1]!).tone, undefined, 'tone:primary resets the item tone too')
  // The control: WITHOUT an override the same items keep their own tones.
  const plain = nativeStatuslineRows(fullSnapshot(), presentation({
    doc: { footer: 'custom', footerLayout: { schemaVersion: 1, rows: [{ left: [{ id: 'token-usage', format: 'pi' }], right: [] }] } },
  }))
  assert.equal(props(children(plain[0]!)[0]!).tone, 'success', 'the un-overridden placement keeps the item tone')
  // And an explicit `auto` keeps the item tone as well.
  const auto = nativeStatuslineRows(fullSnapshot(), presentation({
    doc: { footer: 'custom', footerLayout: { schemaVersion: 1, rows: [{ left: [{ id: 'token-usage', format: 'pi', tone: 'auto' as const }], right: [] }] } },
  }))
  assert.equal(props(children(auto[0]!)[0]!).tone, 'success', "tone:'auto' keeps the item tone")
})

// ── Unsupported: USER command, extension, unknown id, view-scope ────────────

test('a USER command item keeps its placement with the clamped-name unavailable marker', () => {
  const layout = { schemaVersion: 1, rows: [{ left: [{ id: 'user:clock' }, { id: 'cwd' }], right: [] }] }
  const pres = presentation({
    doc: { footer: 'custom', footerLayout: layout },
    userItems: [{ schemaVersion: 1, id: 'user:clock', kind: 'command', command: 'date --rfc-3339=seconds' }],
  })
  const rows = nativeStatuslineRows(fullSnapshot(), pres)
  const segs = children(rows[0]!)
  assert.equal(segs.length, 2, 'the placement is kept, never dropped')
  assert.equal(props(segs[0]!).text, 'Unavailable: clock')
  assert.equal(props(segs[0]!).tone, 'warning')
  assert.equal(props(segs[0]!).priority, 70, 'the fixed unsupported priority (ref.importance absent)')
  assert.equal(String(props(segs[0]!).text).includes('date'), false, 'the command string itself is never painted')
  assert.ok(String(props(segs[1]!).text).includes('dsh-pi-tui'), 'the sibling keeps rendering')
})

test('a long command item name clamps to the visible bound', () => {
  const longName = 'an-environment-name-that-is-far-too-long-for-one-status-segment'
  const layout = { schemaVersion: 1, rows: [{ left: [{ id: `user:${longName}` }], right: [] }] }
  const pres = presentation({
    doc: { footer: 'custom', footerLayout: layout },
    userItems: [{ schemaVersion: 1, id: `user:${longName}`, kind: 'command', command: 'echo x' }],
  })
  const rows = nativeStatuslineRows(fullSnapshot(), pres)
  const text = String(props(children(rows[0]!)[0]!).text)
  assert.ok(text.startsWith('Unavailable: '))
  assert.ok(!text.includes(longName), 'the full name is clamped away')
})

test('an unknown user id and an unknown plain id render the item marker', () => {
  const layout = { schemaVersion: 1, rows: [{ left: [{ id: 'user:ghost' }, { id: 'no-such-item' }], right: [] }] }
  const rows = nativeStatuslineRows(fullSnapshot(), presentation({ doc: { footer: 'custom', footerLayout: layout } }))
  const segs = children(rows[0]!)
  assert.deepEqual(segs.map(seg => String(props(seg).text)), ['Unavailable: item', 'Unavailable: item'])
  assert.equal(props(segs[0]!).tone, 'warning')
})

test('extension items (the ext:* bridge and an owned ext item) render the extension marker', () => {
  const layout = { schemaVersion: 1, rows: [{ left: [{ id: 'ext:*' }, { id: 'ext:acme/uptime' }], right: [] }] }
  const rows = nativeStatuslineRows(fullSnapshot(), presentation({ doc: { footer: 'custom', footerLayout: layout } }))
  const segs = children(rows[0]!)
  assert.deepEqual(segs.map(seg => String(props(seg).text)), ['Unavailable: extension', 'Unavailable: extension'])
  assert.equal(props(segs[0]!).tone, 'warning')
})

test('the retired view-scope placement is inert, not unsupported', () => {
  const layout = { schemaVersion: 1, rows: [{ left: [{ id: 'view-scope' }, { id: 'cwd' }], right: [] }] }
  const rows = nativeStatuslineRows(fullSnapshot(), presentation({ doc: { footer: 'custom', footerLayout: layout } }))
  const segs = children(rows[0]!)
  assert.equal(segs.length, 1, 'view-scope contributes no segment and no marker')
  assert.ok(String(props(segs[0]!).text).includes('dsh-pi-tui'))
})

test('an unavailable placement never carries the user prefix/suffix', () => {
  const layout = {
    schemaVersion: 1,
    rows: [{ left: [{ id: 'user:clock', prefix: 'at:', suffix: '!' }], right: [] }],
  }
  const pres = presentation({
    doc: { footer: 'custom', footerLayout: layout },
    userItems: [{ schemaVersion: 1, id: 'user:clock', kind: 'command', command: 'date' }],
  })
  const rows = nativeStatuslineRows(fullSnapshot(), pres)
  assert.equal(String(props(children(rows[0]!)[0]!).text), 'Unavailable: clock',
    'decoration is for real renderings only')
})

// ── Compatibility with persisted formats ──────────────────────────────────

test('an unknown format degrades to the builtin formatter default, never a crash', () => {
  const layout = { schemaVersion: 1, rows: [{ left: [{ id: 'git-branch', format: 'a-format-that-does-not-exist' }], right: [] }] }
  const rows = nativeStatuslineRows(fullSnapshot(), presentation({ doc: { footer: 'custom', footerLayout: layout } }))
  const segs = children(rows[0]!)
  assert.equal(segs.length, 1)
  assert.ok(String(props(segs[0]!).text).includes('main'), 'the builtin fail-soft default renders the branch')
})

// ── Fallback and row count ──────────────────────────────────────────────────

test('command fallback with footerFallbackMode compact projects the compact row', () => {
  const rows = nativeStatuslineRows(fullSnapshot(), presentation({ doc: { footer: 'command', footerFallbackMode: 'compact' } }))
  assert.equal(rows.length, 1)
  assert.equal(props(rows[0]!).key, 'status-row-1')
  const segs = children(rows[0]!)
  assert.equal(segs.length, 7, 'the full busy compact row')
})

test('a one-row custom layout mounts exactly one status node', () => {
  const layout = { schemaVersion: 1, rows: [{ left: [{ id: 'cwd' }], right: [{ id: 'context' }] }] }
  const rows = nativeStatuslineRows(fullSnapshot(), presentation({ doc: { footer: 'custom', footerLayout: layout } }))
  assert.equal(rows.length, 1)
  assert.deepEqual(children(rows[0]!).map(seg => props(seg).side), [undefined, 'right'])
})

// ── Universal Hide in TSP ───────────────────────────────────────────────────

const NO_AFFORDANCES = { permission: false, model: false, reasoning: false }
const ALL_AFFORDANCES = { permission: true, model: true, reasoning: true }

function segKeys(rows: readonly Node[]): string[] {
  return rows.flatMap(row => children(row).map(seg => String(props(seg).key)))
}

test('default/compact keep the permission item only when its composer affordance is absent', () => {
  const snapshot = fullSnapshot()
  for (const footer of ['default', 'compact'] as const) {
    const pres = presentation({ doc: { footer } })
    const visible = nativeStatuslineRows(snapshot, pres, NO_AFFORDANCES)
    assert.ok(segKeys(visible).includes('status-r1-permission'), `${footer}: the default-On item falls back to visible`)
    const hidden = nativeStatuslineRows(snapshot, pres, ALL_AFFORDANCES)
    assert.ok(!segKeys(hidden).includes('status-r1-permission'), `${footer}: the affordance hides the default-On item`)
    // The rest of the fixed row keeps its exact order and priorities.
    const before = children(visible[0]!).filter(seg => props(seg).key !== 'status-r1-permission')
    const after = children(hidden[0]!)
    assert.deepEqual(after.map(seg => props(seg).key), before.map(seg => props(seg).key),
      `${footer}: hiding one placement must not reorder the others`)
    assert.deepEqual(after.map(seg => props(seg).priority), before.map(seg => props(seg).priority),
      `${footer}: hiding one placement must not change another placement's priority`)
  }
})

test('custom placements prefer the explicit boolean, then the per-id default', () => {
  const layout = {
    schemaVersion: 1,
    rows: [{
      left: [
        { id: 'permission-preset' },
        { id: 'model' },
        { id: 'reasoning' },
        { id: 'cwd' },
        { id: 'context', hideInTsp: true },
        { id: 'context' },
      ],
      right: [],
    }],
  }
  const pres = presentation({ doc: { footer: 'custom', footerLayout: layout } })
  // With every composer control present the three default-On ids hide; the
  // explicitly hidden context placement hides; cwd and the second context
  // placement stay in their persisted positions.
  assert.deepEqual(segKeys(nativeStatuslineRows(fullSnapshot(), pres, ALL_AFFORDANCES)),
    ['footer-r1-l3', 'footer-r1-l5'])
  // Without the composer affordances the absent default-On ids fall back to
  // visible, while the explicit context true stays hidden.
  assert.deepEqual(segKeys(nativeStatuslineRows(fullSnapshot(), pres, NO_AFFORDANCES)),
    ['footer-r1-l0', 'footer-r1-l1', 'footer-r1-l2', 'footer-r1-l3', 'footer-r1-l5'])

  // Explicit false overrides a default-On id even when its control exists;
  // explicit true hides a default-Off id even without any control.
  const overrides = {
    schemaVersion: 1,
    rows: [{
      left: [
        { id: 'model', hideInTsp: false },
        { id: 'permission-preset', hideInTsp: false },
        { id: 'reasoning', hideInTsp: true },
        { id: 'cwd', hideInTsp: true },
      ],
      right: [],
    }],
  }
  const overridePres = presentation({ doc: { footer: 'custom', footerLayout: overrides } })
  assert.deepEqual(segKeys(nativeStatuslineRows(fullSnapshot(), overridePres, ALL_AFFORDANCES)),
    ['footer-r1-l0', 'footer-r1-l1'])
  assert.deepEqual(segKeys(nativeStatuslineRows(fullSnapshot(), overridePres, NO_AFFORDANCES)),
    ['footer-r1-l0', 'footer-r1-l1'])
})

test('a hidden unsupported placement is silent, never an Unavailable marker', () => {
  const userItems = [{ schemaVersion: 1 as const, id: 'user:clock', kind: 'command' as const, command: 'date +%H:%M' }]
  const hiddenLayout = { schemaVersion: 1, rows: [{ left: [{ id: 'user:clock', hideInTsp: true }], right: [] }] }
  const hiddenPres = presentation({ doc: { footer: 'custom', footerLayout: hiddenLayout }, userItems })
  assert.ok(!hiddenPres.notices.includes(TSP_FOOTER_NOTICES.unavailableItems),
    'a fully hidden unsupported placement must not raise the unavailable-items notice')
  const hidden = nativeStatuslineRows(fullSnapshot(), hiddenPres, NO_AFFORDANCES)
  assert.deepEqual(hidden, [], 'a fully hidden row creates no empty status node')

  const shownLayout = { schemaVersion: 1, rows: [{ left: [{ id: 'user:clock' }], right: [] }] }
  const shownPres = presentation({ doc: { footer: 'custom', footerLayout: shownLayout }, userItems })
  assert.ok(shownPres.notices.includes(TSP_FOOTER_NOTICES.unavailableItems),
    'an unhidden unsupported placement keeps the original unavailable notice')
  const shown = nativeStatuslineRows(fullSnapshot(), shownPres, NO_AFFORDANCES)
  assert.equal(shown.length, 1)
  const segs = children(shown[0]!)
  assert.equal(segs.length, 1)
  assert.match(String(props(segs[0]!).text), /^Unavailable:/)

  // A mixed layout keeps the notice for the VISIBLE unsupported placement.
  const mixedLayout = {
    schemaVersion: 1,
    rows: [{ left: [{ id: 'user:clock', hideInTsp: true }, { id: 'ext:acme/uptime' }], right: [] }],
  }
  assert.ok(presentation({ doc: { footer: 'custom', footerLayout: mixedLayout }, userItems }).notices
    .includes(TSP_FOOTER_NOTICES.unavailableItems))
})

test('all-hidden rows and command fallback custom both apply the same filter', () => {
  const layout = {
    schemaVersion: 1,
    rows: [{
      left: [{ id: 'cwd', hideInTsp: true }, { id: 'git-branch' }],
      right: [{ id: 'context', hideInTsp: true }],
    }],
  }
  const rows = nativeStatuslineRows(fullSnapshot(),
    presentation({ doc: { footer: 'command', footerFallbackMode: 'custom', footerLayout: layout } }), NO_AFFORDANCES)
  assert.deepEqual(segKeys(rows), ['footer-r1-l1'], 'the un-hidden branch survives the command fallback projection')

  const allHidden = {
    schemaVersion: 1,
    rows: [{ left: [{ id: 'cwd', hideInTsp: true }], right: [{ id: 'context', hideInTsp: true }] }],
  }
  assert.deepEqual(nativeStatuslineRows(fullSnapshot(),
    presentation({ doc: { footer: 'custom', footerLayout: allHidden } }), NO_AFFORDANCES), [])
})

// ── Mount-local ownership ──────────────────────────────────────────────────

test('two mounts with different USER text definitions never share definitions', () => {
  const mountPres = (text: string): NativeFooterPresentation => presentation({
    doc: { footer: 'custom', footerLayout: { schemaVersion: 1, rows: [{ left: [{ id: 'user:environment' }], right: [] }] } },
    userItems: [{ schemaVersion: 1, id: 'user:environment', kind: 'text', text }],
  })
  const first = mountPres('mount-one-value')
  const second = mountPres('mount-two-value')
  const rowsOf = (pres: NativeFooterPresentation): string[] =>
    nativeStatuslineRows(fullSnapshot(), pres).flatMap(row => children(row).map(seg => String(props(seg).text)))
  assert.ok(rowsOf(first).includes('mount-one-value'), JSON.stringify(rowsOf(first)))
  assert.ok(rowsOf(second).includes('mount-two-value'), JSON.stringify(rowsOf(second)))
  // The first mount's compiled projection is IMMUTABLE: re-rendering it after
  // the second mount compiled still paints its OWN value.
  assert.ok(rowsOf(first).includes('mount-one-value'))
})

// ── The first-party Tasks action through the persisted config source ─────────
//
// These cases go through `resolveTspNativeFooterConfig` (the persisted
// document) instead of a hand-built layout object, so the action is proven on
// the same placement data a real mount uses.

const TASKS_ACTION = 'dsh.footer.tasks.open'

/** Every seg of one projection with the click action it declares. */
function segClicks(rows: readonly Node[]): Array<{ readonly key: unknown; readonly click: unknown }> {
  return rows.flatMap(row => children(row).map(node => {
    const actions = props(node)['actions'] as { readonly click?: unknown } | undefined
    return { key: props(node).key, click: actions?.click }
  }))
}

test('the resolved custom layout gives the action to every real Tasks placement and none to lookalikes', () => {
  const layout = {
    schemaVersion: 1,
    rows: [
      { left: [{ id: 'tasks' }], right: [{ id: 'ext:someone/tasks' }, { id: 'unknown-item', prefix: 'tasks ' }] },
      { left: [{ id: 'tasks' }, { id: 'user:looks-like-tasks' }], right: [] },
    ],
  }
  const pres = presentation({
    doc: { footer: 'custom', footerLayout: layout },
    userItems: [{ schemaVersion: 1, id: 'user:looks-like-tasks', kind: 'text', text: 'tasks 2' }],
  })
  const rows = nativeStatuslineRows(fullSnapshot(), pres, undefined, { tasksAction: TASKS_ACTION })
  const painted = segClicks(rows)
  assert.deepEqual(painted.filter(entry => entry.click !== undefined), [
    { key: 'footer-r1-l0', click: TASKS_ACTION },
    { key: 'footer-r2-l0', click: TASKS_ACTION },
  ], 'both configured Tasks placements act; a repeated placement is still one intent')
  for (const key of ['footer-r1-r0', 'footer-r1-r1', 'footer-r2-l1']) {
    assert.equal(painted.find(entry => entry.key === key)?.click, undefined,
      `${key} renders its own text/marker only`)
  }
})

test('the resolved default and compact presets act on their attention badge only', () => {
  for (const footer of ['default', 'full', 'compact']) {
    const rows = nativeStatuslineRows(fullSnapshot(), presentation({ doc: { footer } }), undefined,
      { tasksAction: TASKS_ACTION })
    assert.deepEqual(segClicks(rows).filter(entry => entry.click !== undefined),
      [{ key: 'status-r1-attention', click: TASKS_ACTION }],
      `${footer}: exactly the attention badge carries the action`)
  }
})

test('without the option the resolved layout keeps its read-only shape', () => {
  const layout = { schemaVersion: 1, rows: [{ left: [{ id: 'tasks' }, { id: 'cwd' }], right: [] }] }
  const pres = presentation({ doc: { footer: 'custom', footerLayout: layout } })
  const inert = nativeStatuslineRows(fullSnapshot(), pres)
  assert.deepEqual(segClicks(inert).filter(entry => entry.click !== undefined), [],
    'a mount that admits no click paints no action at all')
  const actioned = nativeStatuslineRows(fullSnapshot(), pres, undefined, { tasksAction: TASKS_ACTION })
  assert.deepEqual(
    actioned.flatMap(row => children(row).map(seg => props(seg).text)),
    inert.flatMap(row => children(row).map(seg => props(seg).text)),
    'the option never changes the painted text',
  )
})
