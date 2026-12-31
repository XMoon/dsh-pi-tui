/**
 * The action definition table contract: unique ids, valid defaults,
 * protected actions, and no accidental duplicate overlapping defaults.
 * @module @xmoon76/dsh-pi-tui/keybinding-definitions.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  APP_KEYBINDINGS,
  NON_CONFIGURABLE_ACTIONS,
  PROTECTED_HOST_ACTIONS,
  READONLY_VIEWER_ALLOWED_ACTIONS,
  VIEWER_BLOCKED_PARENT_ACTIONS,
} from '../../src/tui/keybindings/definitions.ts'
import { componentKeymap } from '../../src/tui/keybindings/component-keymap.ts'
import { isValidKeyId } from '../../src/tui/keybindings/config.ts'
import { scopesOverlap } from '../../src/tui/keybindings/conflicts.ts'
import type { AppKeybindingId } from '../../src/tui/keybindings/types.ts'

test('each action definition carries its declared identity', () => {
  for (const [id, definition] of Object.entries(APP_KEYBINDINGS)) {
    assert.equal(definition.id, id, 'definition.id must equal its key')
  }
})

test('every default key is a valid KeyId', () => {
  for (const [id, definition] of Object.entries(APP_KEYBINDINGS)) {
    for (const key of definition.defaultKeys) {
      assert.ok(isValidKeyId(key), `default key "${key}" of "${id}" must be a valid KeyId`)
    }
  }
})

test('the disclosure copy matches the canonical transcript-detail vocabulary (post-F6 plan §5.3)', () => {
  // Ctrl+O owns the generic transcript disclosure master — never Thinking.
  assert.equal(APP_KEYBINDINGS['app.transcript.toggleExpand'].description, 'Expand/collapse recent transcript detail')
  // Alt+T owns the independent Thinking disclosure: detail, not visibility.
  assert.equal(APP_KEYBINDINGS['app.transcript.toggleThinking'].description, 'Expand/collapse thinking detail')
  assert.ok(!APP_KEYBINDINGS['app.transcript.toggleThinking'].description.toLowerCase().includes('hide'),
    'Thinking is disclosure, not hide/show')
})

test('every definition carries description, category and scope', () => {
  for (const [id, definition] of Object.entries(APP_KEYBINDINGS)) {
    assert.ok(definition.description.length > 0, `"${id}" needs a description`)
    assert.ok(definition.category.length > 0, `"${id}" needs a category`)
    assert.ok(definition.scope.length > 0, `"${id}" needs a scope`)
  }
})

test('documented default Host gestures and fixed component keys remain stable', () => {
  const defaults = (id: AppKeybindingId): readonly string[] => APP_KEYBINDINGS[id].defaultKeys
  assert.deepEqual(defaults('app.input.submit'), ['enter'])
  assert.deepEqual(defaults('app.input.submitAccelerated'), ['ctrl+enter'])
  // The deprecated fixed-queue action keeps NO default key: Ctrl+Enter
  // belongs to the accelerated gesture, and the old action exists only so a
  // stored remap keeps working.
  assert.deepEqual(defaults('app.input.queue'), [])
  assert.deepEqual(defaults('app.input.steer'), ['ctrl+s'])
  assert.deepEqual(defaults('app.input.dequeue'), ['alt+up'])
  assert.deepEqual(defaults('app.agent.interrupt'), ['escape'])
  assert.deepEqual(defaults('app.exit.request'), ['ctrl+c', 'ctrl+d'])
  assert.deepEqual(defaults('app.transcript.search.view'), ['ctrl+f'])
  assert.deepEqual(defaults('app.transcript.search'), ['ctrl+shift+f'])
  assert.deepEqual(defaults('app.transcript.search.scope'), ['tab'])
  assert.equal(APP_KEYBINDINGS['app.transcript.search.view'].configurable, true)
  assert.equal(APP_KEYBINDINGS['app.transcript.search.scope'].configurable, false)
  assert.deepEqual(defaults('app.transcript.toggleExpand'), ['ctrl+o'])
  assert.deepEqual(defaults('app.transcript.toggleThinking'), ['alt+t'])
  assert.deepEqual(defaults('app.transcript.toggleFullscreen'), [])
  assert.deepEqual(defaults('app.editor.external'), ['ctrl+g'])
  assert.deepEqual(defaults('app.clipboard.pasteMedia'), ['ctrl+v'])
  assert.deepEqual(defaults('app.permission.cycle'), ['shift+tab'])
  assert.deepEqual(defaults('app.todo.toggle'), ['ctrl+t'])
  assert.deepEqual(defaults('app.tasks.open'), [])
  assert.deepEqual(defaults('app.history.search'), ['ctrl+r'])
  assert.deepEqual(defaults('app.shell.dismissSettled'), ['alt+k'])
  assert.deepEqual(defaults('app.worktree.open'), ['alt+g'])
})

test('no accidental duplicate overlapping defaults within the host keymap', () => {
  const byKey = new Map<string, string[]>()
  for (const [id, definition] of Object.entries(APP_KEYBINDINGS)) {
    for (const key of definition.defaultKeys) {
      const list = byKey.get(key) ?? []
      list.push(id)
      byKey.set(key, list)
    }
  }
  for (const [key, ids] of byKey) {
    if (ids.length < 2) continue
    // Same key on multiple actions is legal ONLY when the scopes are
    // disjoint (they live in different keymaps or contexts).
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const left = APP_KEYBINDINGS[ids[i] as AppKeybindingId]
        const right = APP_KEYBINDINGS[ids[j] as AppKeybindingId]
        assert.ok(
          !scopesOverlap(left.scope, right.scope),
          `default key "${key}" overlaps between "${ids[i]}" (${left.scope}) and "${ids[j]}" (${right.scope})`,
        )
      }
    }
  }
})

test('protected host actions are a subset of the definitions', () => {
  for (const action of PROTECTED_HOST_ACTIONS) {
    assert.ok(action in APP_KEYBINDINGS, `protected action "${action}" must be defined`)
  }
  assert.ok(PROTECTED_HOST_ACTIONS.has('app.exit.request'))
  assert.ok(PROTECTED_HOST_ACTIONS.has('app.agent.interrupt'))
  assert.ok(PROTECTED_HOST_ACTIONS.has('app.input.submit'))
})

test('viewer-blocked parent actions keep only the true parent-owned actions', () => {
  for (const action of VIEWER_BLOCKED_PARENT_ACTIONS) {
    assert.ok(action in APP_KEYBINDINGS, `viewer-blocked action "${action}" must be defined`)
  }
  assert.deepEqual([...VIEWER_BLOCKED_PARENT_ACTIONS].sort(), [
    'app.agent.interrupt',
    'app.exit.request',
    'app.input.dequeue',
    'app.input.queue',
    'app.input.steer',
    'app.input.submitAccelerated',
    'app.permission.cycle',
    'app.tasks.open',
    'app.worktree.open',
  ])
})

test('read-only viewer actions admit only the eight child-reading actions', () => {
  for (const action of READONLY_VIEWER_ALLOWED_ACTIONS) {
    assert.ok(action in APP_KEYBINDINGS, `read-only viewer action "${action}" must be defined`)
    assert.ok(!VIEWER_BLOCKED_PARENT_ACTIONS.has(action), `"${action}" cannot be both allowed and blocked`)
  }
  assert.deepEqual([...READONLY_VIEWER_ALLOWED_ACTIONS].sort(), [
    'app.todo.toggle',
    'app.transcript.search',
    'app.transcript.search.view',
    'app.transcript.toggleExpand',
    'app.transcript.toggleThinking',
    'app.visual.copySelected',
    'app.visual.openSelected',
    'app.visual.selectNext',
  ])
  assert.equal(READONLY_VIEWER_ALLOWED_ACTIONS.has('app.editor.external'), false,
    'the external editor stays interactive-child-only')
})

test('reserved Session and Model actions remain unavailable to user configuration', () => {
  for (const action of ['app.session.open', 'app.session.new', 'app.session.resume', 'app.model.open'] as const) {
    const definition = APP_KEYBINDINGS[action]
    assert.equal(definition.availability, 'reserved')
    assert.equal(definition.configurable, false)
    assert.deepEqual(definition.defaultKeys, [])
  }
})

test('tasks.jobs.toggleHistory is the ONE focused, non-configurable h Finished disclosure action', () => {
  const definition = APP_KEYBINDINGS['tasks.jobs.toggleHistory']
  assert.equal(definition.id, 'tasks.jobs.toggleHistory')
  assert.deepEqual(definition.defaultKeys, ['h'])
  assert.equal(definition.scope, 'tasks')
  assert.equal(definition.configurable, false)
  assert.ok(NON_CONFIGURABLE_ACTIONS.has('tasks.jobs.toggleHistory'))
  assert.equal(componentKeymap.keyHint('tasks.jobs.toggleHistory'), 'H', 'the panel control derives its key badge from the one keymap')
})

test('tasks.scope.toggle is reserved with no default key (Finished replaces the old scope chip)', () => {
  const definition = APP_KEYBINDINGS['tasks.scope.toggle']
  assert.equal(definition.availability, 'reserved')
  assert.deepEqual(definition.defaultKeys, [])
  assert.equal(definition.configurable, false)
})

test('modal Peek and Copy Markdown are non-configurable overlay actions with semantic hints', () => {
  for (const [id, key, hint] of [
    ['interaction.togglePeek', 'alt+p', 'Alt+P'],
    ['interaction.copyMarkdown', 'alt+m', 'Alt+M'],
  ] as const) {
    const definition = APP_KEYBINDINGS[id]
    assert.equal(definition.id, id)
    assert.deepEqual(definition.defaultKeys, [key])
    assert.equal(definition.category, 'Question')
    assert.equal(definition.scope, 'overlay')
    assert.equal(definition.configurable, false)
    assert.ok(NON_CONFIGURABLE_ACTIONS.has(id))
    assert.equal(componentKeymap.keyHint(id), hint)
  }
})
