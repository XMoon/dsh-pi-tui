import assert from 'node:assert/strict'
import { test } from 'vitest'
import { sliceByColumn, visibleWidth } from '@xmoon76/pi-tui'
import { FooterComposer, mergeCommandSurface } from '../../src/tui/footer/composer.ts'
import { createBuiltinFooterRegistry } from '../../src/tui/footer/builtin-items.ts'
import { DEFAULT_FOOTER_LAYOUT, COMPACT_FOOTER_LAYOUT } from '../../src/domain/footer/presets.ts'
import { emptyStatusSnapshot, type StatusSnapshot } from '../../src/domain/status/types.ts'

const composer = new FooterComposer(createBuiltinFooterRegistry())

/** A realistic main-subject snapshot. */
function mainSnapshot(): StatusSnapshot {
  const base = emptyStatusSnapshot()
  return {
    ...base,
    composition: { model: { provider: 'deepseek', id: 'flash', displayName: 'flash' } },
    access: { permissionPreset: { id: 'workspace-write', label: 'workspace-write', matched: true } },
    workspace: { cwd: '/home/x/proj', branch: 'main' },
    usage: {
      tokens: { input: 1200, output: 3400, cacheRead: 0, cacheWrite: 0 },
      performance: { llmMs: 8100, firstTokenMs: 0, tokensPerSec: 0 },
      turns: 2,
      steps: 5,
      context: { usedTokens: 25000, windowTokens: 100000, percent: 25 },
    },
  }
}

const CONTEXT = { taskBrowserAvailable: true, extensionFooterText: '' }


test('default footer combines status and usage facts; compact keeps context and counters without the stats row', () => {
  const snap = mainSnapshot()
  const rich: StatusSnapshot = {
    ...snap,
    collaboration: { plan: { effective: true } },
    activity: { ...snap.activity, taskCount: 1, childAgentCount: 2 },
    interaction: { ...snap.interaction, displayPreset: 'focus' },
    usage: { ...snap.usage, performance: { llmMs: 8100, firstTokenMs: 1800, tokensPerSec: 40, sessionTokensPerSec: 12 } },
  }
  const context = { ...CONTEXT, extensionFooterText: '[EXT-SEG]' }
  const rows = plainRows(composer.render({ snapshot: rich, layout: DEFAULT_FOOTER_LAYOUT, width: 200, context }))
  assert.equal(rows.length, 2)
  const status = rows[0]!
  const facts = ['[workspace-write]', '[deepseek/flash]', '1 task running', '2 agents', 'x/proj', 'main', '[EXT-SEG]', '[plan]', 'focus']
  let previous = -1
  for (const fact of facts) {
    const current = status.indexOf(fact)
    assert.ok(current > previous, `status fact out of order or absent: ${fact} in ${status}`)
    previous = current
  }
  assert.ok(status.endsWith('focus'))
  for (const fact of ['↑1.2k', '↓3.4k', 'TTFB 1.8s', 'R5 40', 'All 12 tok/s', 't2/s5']) {
    assert.ok(rows[1]!.includes(fact), `missing usage fact: ${fact}`)
  }
  assert.ok(rows[1]!.endsWith('25k/100k (25%)'))
  const compact = plainRows(composer.render({ snapshot: rich, layout: COMPACT_FOOTER_LAYOUT, width: 200, context }))
  assert.equal(compact.length, 1)
  for (const fact of ['[workspace-write]', '[plan]', '[deepseek/flash]', '1 task running', 'x/proj', 'main', '25%', 't2/s5', '[EXT-SEG]']) {
    assert.ok(compact[0]!.includes(fact), `compact lost ${fact}`)
  }
  assert.ok(!compact[0]!.includes('TTFB') && !compact[0]!.includes('tok/s'))
})

test('a throwing item is isolated (omitted, never crashes the composer)', () => {
  const snap = mainSnapshot()
  const registry = createBuiltinFooterRegistry()
  registry.register({
    id: 'boom',
    label: 'Boom',
    defaultZone: 'left',
    defaultImportance: 0,
    formats: ['x'],
    defaultFormat: 'x',
    render: () => { throw new Error('boom') },
  })
  const composer2 = new FooterComposer(registry)
  const layout = {
    schemaVersion: 1 as const,
    rows: [{ left: [{ id: 'boom' }, { id: 'model' }], right: [] }],
  }
  const actual = composer2.render({ snapshot: snap, layout, width: 100, context: CONTEXT })
  assert.ok(actual.includes('[deepseek/flash]'), `the surviving item must render:\n${actual}`)
  assert.ok(!actual.includes('boom'), `the throwing item must be omitted:\n${actual}`)
})

test('each footer item renders preferred once per frame and compact only when fitting demands it', () => {
  const snap = mainSnapshot()
  const registry = createBuiltinFooterRegistry()
  let preferred = 0
  let compact = 0
  registry.register({
    id: 'counter',
    label: 'Counter',
    defaultZone: 'left',
    defaultImportance: 50,
    formats: ['plain'],
    defaultFormat: 'plain',
    render: (_snapshot, _ref, density) => {
      if (density === 'preferred') {
        preferred += 1
        return { spans: [{ text: 'LONG-PREFERRED' }] }
      }
      compact += 1
      return { spans: [{ text: 'S' }] }
    },
  })
  registry.register({
    id: 'fixed-right',
    label: 'Fixed',
    defaultZone: 'right',
    defaultImportance: 50,
    formats: ['plain'],
    defaultFormat: 'plain',
    render: () => ({ spans: [{ text: 'RRRR' }] }),
  })
  const composer2 = new FooterComposer(registry)
  const layout = {
    schemaVersion: 1 as const,
    rows: [{ left: [{ id: 'counter' }], right: [{ id: 'fixed-right' }] }],
  }
  const wide = composer2.render({ snapshot: snap, layout, width: 40, context: CONTEXT })
  assert.ok(wide.includes('LONG-PREFERRED'))
  assert.equal(preferred, 1, 'preferred renders once for the item')
  assert.equal(compact, 0, 'wide frames never render compact')

  const narrow = composer2.render({ snapshot: snap, layout, width: 8, context: CONTEXT })
  assert.ok(narrow.includes('S'))
  assert.equal(preferred, 2, 'the next frame still renders preferred once')
  assert.equal(compact, 1, 'the compact fallback keeps working')
})


test('command footer replaces only the last granted row with the instruction and preserves a zero grant', () => {
  const instruction = { id: 'exit-confirm', text: [{ text: 'Press Ctrl+D again to exit' }], priority: 100 }
  const rows = ['command first', 'command second', 'not granted']
  const budget = { total: 2 }
  const normal = mergeCommandSurface(rows, undefined, 40, budget)
  assert.equal(normal, 'command first\ncommand second')
  const armed = plainRows(mergeCommandSurface(rows, instruction, 40, budget))
  assert.deepEqual(armed, ['command first', 'Press Ctrl+D again to exit'])
  assert.equal(mergeCommandSurface(rows, instruction, 40, { total: 0 }), '')
  assert.deepEqual(plainRows(mergeCommandSurface([], instruction, 40, budget)), ['Press Ctrl+D again to exit'])
  assert.equal(mergeCommandSurface([], undefined, 40, budget), '')
  assert.equal(mergeCommandSurface(rows, { ...instruction, text: [{ text: '  ' }] }, 40, budget), normal)
  const narrow = plainRows(mergeCommandSurface(rows, instruction, 12, budget))
  assert.equal(narrow.length, 2)
  assert.ok(narrow.every(row => visibleWidth(row) <= 12))
  assert.ok(narrow[1]!.startsWith('Press Ctrl'))
})

/** Deep-mutable build shape (the snapshot is deeply readonly). */
type DeepMutable<T> = { -readonly [K in keyof T]: DeepMutable<T[K]> }

test('a row that becomes the ONLY logical line follows the SAME 1..2-line contract', () => {
  // A 2-row layout whose FIRST row renders empty (every item unavailable,
  // e.g. an unloaded extension item): the survivor is an ordinary row, NOT
  // a role-assigned tail — it keeps the uniform per-row contract (at most
  // TWO physical lines within the global budget), with no position-based
  // single-line cap (plan 2026-08-31 §6.2/Step 4).
  const snap = emptyStatusSnapshot() as DeepMutable<StatusSnapshot>
  snap.usage = {
    tokens: { input: 1200, output: 3400, cacheRead: 0, cacheWrite: 0 },
    performance: { llmMs: 8100, firstTokenMs: 0, tokensPerSec: 0 },
    turns: 2,
    steps: 5,
  }
  const text = composer.render({
    snapshot: snap,
    layout: {
      schemaVersion: 1,
      rows: [
        { left: [{ id: 'ext:gone/unknown' }], right: [] },
        { left: [{ id: 'stats-line' }], right: [] },
      ],
    },
    width: 30,
    context: CONTEXT,
  })
  const plain = text.replace(/\x1b\[[0-9;]*m/g, '')
  const lines = plain.split('\n')
  assert.ok(lines.length >= 1 && lines.length <= 2, `the lone row must respect the uniform per-row contract:\n${plain}`)
  assert.ok(plain.includes('↑1.2k'), `the row content must survive:\n${plain}`)
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= 30, `every physical row stays inside the width:\n${plain}`)
  }
})

test('an EMPTY stats row does not cap the status row as if it were the stats tail', () => {
  // A 2-row layout whose STATS row renders empty (no usage facts): the
  // FIRST (status) row is the only line and is NOT the stats row — it
  // must keep the budgeted wrap, not be force-capped to one physical row.
  const snap = emptyStatusSnapshot() as DeepMutable<StatusSnapshot>
  snap.composition.model = { provider: 'deepseek', id: 'flash', displayName: 'flash' }
  snap.access.permissionPreset = { id: 'workspace-write', label: 'workspace-write', matched: true }
  snap.workspace = { cwd: '/very/long/path/that/wraps/a/lot', branch: 'main' }
  const text = composer.render({
    snapshot: snap,
    layout: {
      schemaVersion: 1,
      rows: [
        { left: [{ id: 'permission-preset' }, { id: 'model' }, { id: 'cwd' }], right: [] },
        { left: [{ id: 'stats-line' }], right: [] },
      ],
    },
    width: 40,
    context: CONTEXT,
  })
  const plain = text.replace(/\x1b\[[0-9;]*m/g, '')
  const lines = plain.split('\n')
  assert.ok(lines.length > 1, `the status row must keep its budgeted wrap:\n${plain}`)
})

/** A snapshot whose builtin `model` and `tasks` placements render richly. */
function clickableSnapshot(): StatusSnapshot {
  const snap = emptyStatusSnapshot() as DeepMutable<StatusSnapshot>
  snap.composition.model = { provider: 'deepseek', id: 'deepseek-v4-flash', displayName: 'deepseek-v4-flash' }
  snap.access.permissionPreset = { id: 'danger-full-access', label: 'danger-full-access', matched: true }
  snap.activity.taskCount = 2
  snap.activity.childAgentCount = 1
  snap.workspace = { cwd: '/home/xmoon/project/dsh-pi-tui', branch: 'feat/footer-click' }
  snap.usage.tokens = { input: 1200, output: 3400, cacheRead: 0, cacheWrite: 0 }
  snap.usage.turns = 12
  snap.usage.steps = 38
  snap.usage.context = { usedTokens: 160000, windowTokens: 1_000_000, percent: 16 }
  return snap as StatusSnapshot
}

const plainRows = (text: string): string[] => text.split('\n').map(row => row.replace(/\x1b\[[0-9;:]*m/g, ''))

test('default and compact layouts publish the exact visible model and tasks cells', () => {
  const snap = clickableSnapshot()
  for (const layout of [DEFAULT_FOOTER_LAYOUT, COMPACT_FOOTER_LAYOUT]) {
    for (const width of [200, 120, 80, 44]) {
      const options = { snapshot: snap, layout, width, context: CONTEXT }
      const projection = composer.compose(options)
      assert.ok(projection.hits.length >= 2, `model and tasks must publish hits at w=${width}`)
      const rows = plainRows(projection.text)
      for (const hit of projection.hits) {
        assert.ok(hit.row >= 0 && hit.row < rows.length, `hit row must be a painted row (w=${width})`)
        assert.ok(hit.startCol >= 0 && hit.startCol < hit.endCol && hit.endCol <= width,
          `hit cells must stay inside the terminal (w=${width}): ${JSON.stringify(hit)}`)
        const slice = sliceByColumn(rows[hit.row]!, hit.startCol, hit.endCol-hit.startCol, true)
        if (hit.id === 'model') assert.ok(slice.includes('deepseek/') || slice.includes('deepseek-'), `model cells: ${JSON.stringify(slice)}`)
        else assert.ok(slice.startsWith('[') && slice.endsWith(']'), `tasks cells: ${JSON.stringify(slice)}`)
        assert.ok(!slice.includes('  '), `a hit never spans the separator/gap: ${JSON.stringify(slice)}`)
      }
    }
  }
})

test('only current first-party placements publish hits; zero grant, instructions and spoofed items do not', () => {
  const snap = clickableSnapshot()
  assert.deepEqual(
    composer.compose({
      snapshot: snap,
      layout: DEFAULT_FOOTER_LAYOUT,
      width: 100,
      context: CONTEXT,
    }).hits.map(hit => hit.id).sort(),
    ['model', 'tasks'],
  )
  const noBudget = composer.compose({
    snapshot: snap,
    layout: DEFAULT_FOOTER_LAYOUT,
    width: 100,
    context: CONTEXT,
    physicalLineBudget: { perRow: 2, total: 0 },
  })
  assert.deepEqual(noBudget, { text: '', hits: [] })
  // A user item that spells the builtin badge stays inert: identity is the
  // builtin DEFINITION OBJECT, never the id or the text.
  const registry = createBuiltinFooterRegistry()
  registry.setCustomSource({
    ids: () => ['user:model'],
    definition: () => ({
      id: 'user:model',
      label: 'Fake model',
      defaultZone: 'left',
      defaultImportance: 100,
      formats: ['badge'],
      defaultFormat: 'badge',
      render: () => ({ spans: [{ text: '[deepseek/deepseek-v4-flash]' }] }),
    }),
  })
  const withCustom = new FooterComposer(registry).compose({
    snapshot: snap,
    layout: { schemaVersion: 1, rows: [{ left: [{ id: 'user:model' }, { id: 'tasks' }], right: [] }] },
    width: 100,
    context: CONTEXT,
  })
  assert.deepEqual(withCustom.hits.map(hit => hit.id), ['tasks'],
    'only the real builtin object publishes a hit; the same words from a custom item do not')
  // The instruction OVERLAYS the last painted row and never publishes a
  // cell there; the Footer height is unchanged.
  const baseline = composer.compose({
    snapshot: snap,
    layout: DEFAULT_FOOTER_LAYOUT,
    width: 100,
    context: CONTEXT,
  })
  const withInstruction = composer.compose({
    snapshot: snap,
    layout: DEFAULT_FOOTER_LAYOUT,
    width: 100,
    context: CONTEXT,
    instruction: { id: 'exit-confirm', text: [{ text: 'Press Ctrl+D again to exit' }], priority: 100 },
  })
  const baselineRows = plainRows(baseline.text)
  const instructionRows = plainRows(withInstruction.text)
  assert.equal(instructionRows.length, baselineRows.length, 'the instruction must not change the Footer height')
  const instructionRow = instructionRows.length - 1
  assert.ok(instructionRows[instructionRow]!.includes('Press Ctrl+D again to exit'))
  assert.ok(withInstruction.hits.every(hit => hit.row !== instructionRow),
    'the Host instruction line is never clickable')
  // The `↓ view` hint is the KEYBOARD Quick admission, never the mouse
  // capability: without the hint the tasks placement still publishes its hit.
  const withoutHint = composer.compose({
    snapshot: snap,
    layout: COMPACT_FOOTER_LAYOUT,
    width: 120,
    context: { taskBrowserAvailable: false, extensionFooterText: '' },
  })
  assert.ok(!plainRows(withoutHint.text).join('\n').includes('↓ view'), 'the hint is genuinely absent')
  assert.ok(withoutHint.hits.some(hit => hit.id === 'tasks'),
    'the Full Task Center click does not depend on the ↓ Quick hint')
})
