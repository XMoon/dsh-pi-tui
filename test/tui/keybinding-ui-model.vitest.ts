import assert from 'node:assert/strict'
import { test } from 'vitest'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { HostKeybindingManager, normalizedKeyToKeyId } from '../../src/tui/keybindings/manager.ts'
import { KeybindingRegistry } from '../../src/extension/internal/keybinding-registry.ts'
import {
  buildKeybindingEditorModel,
  searchKeybindingRows,
  searchMatchesLeader,
  type KeybindingEditorRow,
} from '../../src/tui/keybindings/ui/model.ts'

function modelFor(raw: unknown) {
  const manager = new HostKeybindingManager()
  const parsed = parseUserKeybindings(raw)
  manager.setUserConfiguration(parsed)
  const model = buildKeybindingEditorModel(manager, parsed)
  return { manager, model }
}

test('editor model preserves defaults and exposes real category sections', () => {
  const { manager, model } = modelFor(undefined)
  try {
    const submit = model.rows.find(row => row.id === 'app.input.submit')!
    assert.equal(submit.customized, false)
    assert.deepEqual(submit.effective.map(binding => binding.key), ['enter'])
    assert.equal(submit.status, 'default')
    const unbound = model.rows.find(row => row.id === 'app.tasks.open')!
    assert.deepEqual(unbound.defaults, [])
    assert.deepEqual(unbound.effective, [{ kind: 'direct', key: 'down' }])
    assert.deepEqual(unbound.conditional, [{ kind: 'direct', key: 'down' }])
    assert.ok(unbound.conditionalDescription, 'the conditional affordance is distinguished from ordinary shortcuts')
    assert.match(unbound.conditionalDescription, /last visual line/)
    assert.match(unbound.conditionalDescription, /active tasks/)
    assert.equal(unbound.status, 'unbound')
    const trulyUnbound = model.rows.find(row => row.id === 'app.transcript.toggleFullscreen')!
    assert.deepEqual(trulyUnbound.effective, [])
    assert.equal(trulyUnbound.status, 'unbound')
    assert.ok(model.sections.every(section => section.rows.length > 0 && section.rows.every(row => row.category === section.category)))
    assert.deepEqual(new Set(model.sections.flatMap(section => section.rows.map(row => row.id))), new Set(model.rows.map(row => row.id)))
    assert.equal(model.leader.key, undefined)
  } finally {
    manager.dispose()
  }
})

test('untouched rows expose only surviving effective defaults for editing', () => {
  const { manager, model } = modelFor({ 'app.history.search': 'ctrl+t' })
  try {
    const todo = model.rows.find(row => row.id === 'app.todo.toggle')!
    assert.deepEqual(todo.defaults, [{ kind: 'direct', key: 'ctrl+t' }])
    assert.deepEqual(todo.editableDefaults, [])
    assert.deepEqual(todo.effective, [])
    assert.equal(todo.status, 'unbound')
  } finally {
    manager.dispose()
  }
})

test('partial default shadowing leaves only the surviving default editable', () => {
  const { manager, model } = modelFor({ 'app.todo.toggle': 'ctrl+c' })
  try {
    const row = model.rows.find(row => row.id === 'app.exit.request')!
    assert.deepEqual(row.defaults, [{ kind: 'direct', key: 'ctrl+c' }, { kind: 'direct', key: 'ctrl+d' }])
    assert.deepEqual(row.editableDefaults, [{ kind: 'direct', key: 'ctrl+d' }])
    assert.deepEqual(row.effective, [{ kind: 'direct', key: 'ctrl+d' }])
  } finally {
    manager.dispose()
  }
})

test('a Down remap of the task browser keeps its conditional metadata', () => {
  const { manager, model } = modelFor({ 'app.tasks.open': 'down' })
  try {
    const row = model.rows.find(candidate => candidate.id === 'app.tasks.open')!
    assert.deepEqual(row.effective, [{ kind: 'direct', key: 'down' }])
    assert.deepEqual(row.conditional, [{ kind: 'direct', key: 'down' }])
    assert.ok(row.conditionalDescription)
  } finally {
    manager.dispose()
  }
})

test('a conflicted Down task binding keeps its conditional metadata', () => {
  const { manager, model } = modelFor({
    'app.tasks.open': 'down',
    'app.todo.toggle': 'down',
  })
  try {
    const row = model.rows.find(candidate => candidate.id === 'app.tasks.open')!
    assert.equal(row.conflict, true)
    assert.deepEqual(row.effective, [])
    assert.deepEqual(row.conditional, [{ kind: 'direct', key: 'down' }])
  } finally {
    manager.dispose()
  }
})

test('safe mode marks persisted action overrides as ignored defaults', () => {
  const manager = new HostKeybindingManager()
  const parsed = parseUserKeybindings({ 'app.todo.toggle': 'ctrl+y' })
  manager.setSafeMode(true)
  manager.setUserConfiguration(parsed)
  const model = buildKeybindingEditorModel(manager, parsed)
  try {
    const row = model.rows.find(candidate => candidate.id === 'app.todo.toggle')!
    assert.equal(row.safeMode, true)
    assert.equal(row.status, 'safe-mode')
    assert.equal(row.customized, true)
    assert.deepEqual(row.effective, [{ kind: 'direct', key: 'ctrl+t' }])
  } finally {
    manager.dispose()
  }
})

test('search matches action ids, effective keys, and replaced defaults', () => {
  const { manager, model } = modelFor({ 'app.todo.toggle': 'ctrl+y' })
  try {
    const oldKeyMatches = searchKeybindingRows(model.rows, 'ctrl+t')
    assert.ok(oldKeyMatches.some(match => match.row.id === 'app.todo.toggle'))

    const actionMatches = searchKeybindingRows(model.rows, 'todo ctrl+y')
    assert.deepEqual(actionMatches.map(match => match.row.id), ['app.todo.toggle'])
    assert.equal(model.rows.find(row => row.id === 'app.todo.toggle')!.status, 'customized')
  } finally {
    manager.dispose()
  }
})

function searchRow(
  id: string,
  fields: Partial<KeybindingEditorRow['searchFields']> & { readonly label: string },
): KeybindingEditorRow {
  return {
    id,
    searchFields: {
      label: fields.label,
      description: fields.description ?? '',
      action: fields.action ?? id,
      category: fields.category ?? 'General',
      effective: fields.effective ?? '',
      defaults: fields.defaults ?? '',
    },
  } as unknown as KeybindingEditorRow
}

test('search uses official TextSearchIndex tiers over identity and substring-only prose', () => {
  const rows = [
    searchRow('key-only', { label: 'Other', description: '/x/compact', category: 'General' }),
    searchRow('subsequence', { label: 'c-o-m-p-a-c-t' }),
    searchRow('substring', { label: 'my compact' }),
    searchRow('prefix', { label: 'compact' }),
    searchRow('refactor', {
      label: 'Refactor build', action: 'app.refactor', effective: 'ctrl+r', defaults: 'ctrl+r',
      description: 'Refactoring prose', category: 'General',
    }),
    searchRow('prose', { label: 'Wrap action', description: 'Wrap long lines', category: 'Layout' }),
    searchRow('cjk', { label: '项目工作区', action: 'app.cjk' }),
  ]
  const ids = (query: string): readonly string[] =>
    searchKeybindingRows(rows, query).map(match => String(match.row.id))
  assert.deepEqual(ids('comp'), ['prefix', 'substring', 'subsequence', 'key-only'],
    'prefix > fuzzy substring > word-start subsequence > substring key; ties keep row order')
  assert.deepEqual(
    searchKeybindingRows(rows, 'comp').find(match => String(match.row.id) === 'key-only')?.fields,
    ['description'],
    'the compatibility fields list still names the matched substring field',
  )
  assert.deepEqual(ids('fab'), [], 'fab must not match inside Refactor build')
  assert.deepEqual(ids('wll'), [], 'scattered prose letters must not fuzzy-match a substring-only field')
  assert.deepEqual(ids('long lines'), ['prose'], 'a contiguous description phrase still matches')
  assert.deepEqual(ids('lay'), ['prose'], 'category stays searchable as a substring key')
  assert.deepEqual(ids('工作'), ['cjk'], 'CJK characters are word starts')
})

test('search combines fuzzy action/key words with AND and keeps leader on the official index', () => {
  const rows = [
    searchRow('app.todo.toggle', {
      label: 'Toggle todo', action: 'app.todo.toggle', effective: 'ctrl+y', defaults: 'ctrl+t',
      description: 'Switch the task', category: 'Tasks',
    }),
  ]
  assert.deepEqual(searchKeybindingRows(rows, 'att').map(match => String(match.row.id)), ['app.todo.toggle'],
    'word-start subsequence across action separators finds app.todo.toggle')
  assert.deepEqual(searchKeybindingRows(rows, 'todo ctrl+y').map(match => String(match.row.id)), ['app.todo.toggle'],
    'every whitespace term must match some fuzzy key')
  assert.deepEqual(searchKeybindingRows(rows, 'todo nope').map(match => String(match.row.id)), [])
  assert.deepEqual(searchKeybindingRows(rows, '   ').map(match => String(match.row.id)), ['app.todo.toggle'])
  const unbound = { key: undefined, customized: false, safeMode: false } as unknown as Parameters<typeof searchMatchesLeader>[0]
  assert.equal(searchMatchesLeader(unbound, 'leader'), true)
  assert.equal(searchMatchesLeader(unbound, 'unbound'), true)
  assert.equal(searchMatchesLeader(unbound, 'zzz'), false)
  const bound = { ...unbound, key: 'ctrl+q' as never }
  assert.equal(searchMatchesLeader(bound, 'ctrl+q'), true)
})

test('model marks disabled, fixed, leader, and conflicting states distinctly', () => {
  const { manager, model } = modelFor({
    leader: 'ctrl+q',
    'app.todo.toggle': false,
    'app.transcript.toggleExpand': 'ctrl+y',
    'app.history.search': 'ctrl+y',
    'app.input.steer': '<leader>t',
  })
  try {
    const disabled = model.rows.find(row => row.id === 'app.todo.toggle')!
    const fixed = model.rows.find(row => row.id === 'question.confirm')!
    const conflict = model.rows.find(row => row.id === 'app.transcript.toggleExpand')!
    const leader = model.rows.find(row => row.id === 'app.input.steer')!
    assert.equal(disabled.status, 'disabled')
    assert.deepEqual(disabled.effective, [])
    assert.equal(fixed.status, 'fixed')
    assert.equal(fixed.fixed, true)
    assert.equal(conflict.conflict, true)
    assert.equal(conflict.status, 'conflict')
    assert.deepEqual(leader.effective, [{ kind: 'leader', key: 't' }])
    assert.equal(model.leader.key, 'ctrl+q')
    assert.match(model.summary, /customized/)
    assert.match(model.summary, /disabled/)
    assert.match(model.summary, /conflict/)
  } finally {
    manager.dispose()
  }
})

test('the model lists question.toggleSelection as a fixed row with its Space default', () => {
  // Plan §15: the fixed action is visible in the editor with a readable
  // label and its default key — never configurable.
  const { manager, model } = modelFor({})
  try {
    const row = model.rows.find(candidate => candidate.id === 'question.toggleSelection')
    assert.ok(row !== undefined, 'the row must exist')
    assert.equal(row.status, 'fixed')
    assert.equal(row.fixed, true)
    assert.deepEqual(row.effective, [{ kind: 'direct', key: 'space' }])
    assert.equal(manager.keysFor('question.toggleSelection').length, 0, 'focused-component actions never enter the host keymap')
  } finally {
    manager.dispose()
  }
})

test('the real plugin registry rejects a second same-key binding before the Manager sees a snapshot', () => {
  const registry = new KeybindingRegistry()
  const first = registry.register({
    id: 'plugin-a',
    key: { key: 'y', ctrl: true, alt: true, shift: false, super: false },
    action: 'open-search',
  }, 'owner-a')
  assert.throws(() => registry.register({
    id: 'plugin-b',
    key: { key: 'y', ctrl: true, alt: true, shift: false, super: false },
    action: 'cancel-activity',
  }, 'owner-b'), /duplicate keybinding/)
  const snapshot = registry.snapshot()
  assert.equal(snapshot.bindings.length, 1, 'the rejected registration never enters the snapshot')
  assert.equal(snapshot.bindings[0]?.id, 'plugin-a')

  // Mirror the one production sync seam in TuiApp.setPluginKeybindingRules:
  // the real registry snapshot is normalized into Manager plugin rules.
  const manager = new HostKeybindingManager()
  manager.setPluginRules(snapshot.bindings.map(binding => ({
    id: binding.id,
    action: binding.action,
    key: normalizedKeyToKeyId(binding.key),
  })))
  const parsed = parseUserKeybindings(undefined)
  manager.setUserConfiguration(parsed)
  const model = buildKeybindingEditorModel(manager, parsed)
  try {
    assert.equal(model.conflictCount, 0, 'one accepted plugin binding cannot form a plugin-only conflict')
    assert.equal(model.rows.filter(row => row.conflict).length, 0)
  } finally {
    manager.dispose()
    first.dispose()
  }
})

test('a lower-priority plugin rule is shadowed, never mislabeled as a runtime conflict', () => {
  // The resolver priority table makes plugin rules (10) strictly lower than
  // builtin (100) and user (200) rules, so a shared key is shadowed rather
  // than a same-priority conflict. The projection must not invent a mixed
  // record from the different-priority encounter.
  const manager = new HostKeybindingManager()
  const parsed = parseUserKeybindings({ 'app.input.submit': 'ctrl+alt+x' })
  manager.setPluginRules([{ id: 'plugin-a', action: 'submit-draft', key: 'ctrl+alt+x' }])
  manager.setUserConfiguration(parsed)
  const model = buildKeybindingEditorModel(manager, parsed)
  try {
    assert.equal(model.conflictCount, 0)
    assert.equal(model.rows.filter(row => row.conflict).length, 0)
  } finally {
    manager.dispose()
  }
})
