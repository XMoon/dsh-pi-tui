/**
 * The EffectiveKeymap resolver contract (plan §21): default resolve, user
 * override, disabled binding, multi-key, context filtering, source
 * priority.
 * @module @xmoon76/dsh-pi-tui/keybinding-resolver.test
 */

import assert from 'node:assert/strict'
import { test, onTestFinished } from 'vitest'
import { deriveKeybindingContext } from '../../src/tui/keybindings/context.ts'
import { HostKeybindingManager } from '../../src/tui/keybindings/manager.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import type { PluginKeybindingRule } from '../../src/tui/keybindings/effective-keymap.ts'
import { scopesOverlap } from '../../src/tui/keybindings/conflicts.ts'
import type { KeybindingContext } from '../../src/tui/keybindings/types.ts'

function keymap(options: {
  userBindings?: Record<string, unknown>
  pluginRules?: readonly PluginKeybindingRule[]
  safeMode?: boolean
} = {}): HostKeybindingManager {
  const manager = new HostKeybindingManager()
  onTestFinished(() => manager.dispose())
  manager.setUserConfiguration(parseUserKeybindings(options.userBindings ?? {}))
  if (options.pluginRules) manager.setPluginRules(options.pluginRules)
  if (options.safeMode) manager.setSafeMode(true)
  return manager
}

function taskContext(overrides: Partial<Parameters<typeof deriveKeybindingContext>[0]> = {}) {
  return deriveKeybindingContext({
    focusedSeat: 'editor', editorEmpty: false, quickDownEligible: true,
    tasksActive: true, ...overrides,
  })
}

const editorContext: KeybindingContext = deriveKeybindingContext({ focusedSeat: 'editor' })

test('default resolve: ctrl+s → app.input.steer', () => {
  const km = keymap()
  const resolution = km.resolve('\x13', editorContext) // ctrl+s
  assert.ok(resolution !== undefined)
  assert.equal(resolution.action, 'app.input.steer')
  assert.equal(resolution.source, 'builtin')
})

test('default resolve: ctrl+o → app.transcript.toggleExpand', () => {
  const km = keymap()
  const resolution = km.resolve('\x0f', editorContext) // ctrl+o
  assert.ok(resolution !== undefined)
  assert.equal(resolution.action, 'app.transcript.toggleExpand')
})

test('default resolve: shift+tab → app.permission.cycle', () => {
  const km = keymap()
  const resolution = km.resolve('\x1b[Z', editorContext) // shift+tab
  assert.ok(resolution !== undefined)
  assert.equal(resolution.action, 'app.permission.cycle')
})

test('default resolve: alt+up → app.input.dequeue', () => {
  const km = keymap()
  const resolution = km.resolve('\x1b[1;3A', editorContext) // alt+up (CSI-u)
  assert.ok(resolution !== undefined)
  assert.equal(resolution.action, 'app.input.dequeue')
})

test('multi-key action: ctrl+c and ctrl+d both resolve to app.exit.request', () => {
  const km = keymap()
  assert.equal(km.resolve('\x03', editorContext)?.action, 'app.exit.request') // ctrl+c
  assert.equal(km.resolve('\x04', editorContext)?.action, 'app.exit.request') // ctrl+d
})

test('unbound keys resolve to undefined', () => {
  const km = keymap()
  assert.equal(km.resolve('a', editorContext), undefined)
  assert.equal(km.resolve('\x1b[1;5C', editorContext), undefined) // ctrl+right
})

test('user override replaces the builtin key', () => {
  const km = keymap({ userBindings: { 'app.input.steer': 'ctrl+x' } })
  // The new key resolves…
  assert.equal(km.resolve('\x18', editorContext)?.action, 'app.input.steer') // ctrl+x
  // …and the old key no longer does.
  assert.equal(km.resolve('\x13', editorContext), undefined) // ctrl+s
})

test('user override with multiple keys', () => {
  const km = keymap({ userBindings: { 'app.input.steer': ['ctrl+s', 'ctrl+shift+s'] } })
  assert.equal(km.resolve('\x13', editorContext)?.action, 'app.input.steer')
  assert.equal(km.resolve('\x1b[115;6u', editorContext)?.action, 'app.input.steer') // ctrl+shift+s
})

test('false disables the action entirely', () => {
  const km = keymap()
  const raw = '\x1bt'
  assert.equal(km.resolve(raw, editorContext)?.action, 'app.transcript.toggleThinking')
  km.setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleThinking': false }))
  assert.equal(km.resolve(raw, editorContext), undefined) // alt+t
  assert.deepEqual(km.keysFor('app.transcript.toggleThinking'), [])
})

test('user override beats builtin on the same physical key', () => {
  const km = keymap({ userBindings: { 'app.todo.toggle': 'ctrl+s' } })
  const resolution = km.resolve('\x13', editorContext)
  assert.equal(resolution?.action, 'app.todo.toggle')
  assert.equal(resolution?.source, 'user')
  assert.deepEqual(km.keysFor('app.input.steer'), [])
})

test('a Host remap wins over a plugin chord, which is otherwise available', () => {
  const pluginRules = [{ id: 'plugin-1', action: 'submit-draft', key: 'ctrl+alt+x' }] as const
  const raw = '\x1b[120;7u'
  const km = keymap({ pluginRules })
  assert.equal(km.resolve(raw, editorContext)?.action, 'submit-draft')
  km.setUserConfiguration(parseUserKeybindings({ 'app.input.steer': 'ctrl+alt+x' }))
  assert.equal(km.resolve(raw, editorContext)?.action, 'app.input.steer')
})

test('Down follows the actual Task Quick admission, including a nonempty final visual line', () => {
  const km = keymap()
  assert.equal(km.resolve('\x1b[B', taskContext())?.action, 'app.tasks.open')
  for (const overrides of [
    { quickDownEligible: false }, { tasksActive: false },
    { editorPromptMode: false }, { focusedSeat: 'overlay' as const },
  ]) {
    assert.equal(km.resolve('\x1b[B', taskContext(overrides)), undefined)
  }
})

test('focused-component actions never resolve in the host keymap', () => {
  const km = keymap()
  // 'down' must resolve to the host affordance, never question.cursorDown.
  const context = taskContext()
  assert.equal(km.resolve('\x1b[B', context)?.action, 'app.tasks.open')
  // 'e' (question.toggleExpand) and 'i' (tasks.interrupt) stay unbound.
  assert.equal(km.resolve('e', context), undefined)
  assert.equal(km.resolve('i', context), undefined)
})

test('safe mode ignores user overrides', () => {
  const km = keymap({ userBindings: { 'app.input.steer': 'ctrl+x' }, safeMode: true })
  assert.equal(km.resolve('\x13', editorContext)?.action, 'app.input.steer') // ctrl+s still steers
  assert.equal(km.resolve('\x18', editorContext), undefined) // ctrl+x unbound
})

test('keysFor / primaryKeyFor / keyHint reflect the effective map', () => {
  const km = keymap({ userBindings: { 'app.permission.cycle': 'alt+p' } })
  assert.deepEqual(km.keysFor('app.permission.cycle'), ['alt+p'])
  assert.equal(km.primaryKeyFor('app.permission.cycle'), 'alt+p')
  assert.equal(km.keyHint('app.permission.cycle'), 'Alt+P')
  assert.equal(km.keyHint('app.transcript.toggleFullscreen'), '')
})

test('a Task Quick remap and Down share the actual admission predicate', () => {
  const km = keymap({ userBindings: { 'app.tasks.open': 'ctrl+x' } })
  for (const raw of ['\x18', '\x1b[B']) {
    assert.equal(km.resolve(raw, taskContext())?.action, 'app.tasks.open')
    for (const overrides of [
      { quickDownEligible: false }, { tasksActive: false },
      { editorPromptMode: false }, { focusedSeat: 'overlay' as const },
    ]) {
      assert.equal(km.resolve(raw, taskContext(overrides)), undefined)
    }
  }
})

test('false disables the conditional composition rule too', () => {
  // Review round 1: `false` disables every source of the action's keys —
  // including the conditional Down affordance.
  const km = keymap({ userBindings: { 'app.tasks.open': false } })
  const idle = taskContext()
  assert.equal(km.resolve('\x1b[B', idle), undefined, 'the ↓ affordance must be disabled too')
  assert.deepEqual(km.keysFor('app.tasks.open'), [])
})

test('snapshot lists every action with its effective keys and sources', () => {
  const km = keymap({ userBindings: { 'app.input.steer': 'ctrl+x' } })
  const snapshot = km.snapshot()
  assert.ok(snapshot.revision >= 1)
  const steer = snapshot.bindings.find(binding => binding.action === 'app.input.steer')
  assert.ok(steer !== undefined)
  assert.deepEqual(steer.keys, ['ctrl+x'])
  assert.equal(steer.source, 'user')
  assert.equal(steer.scope, 'agent-running')
  assert.deepEqual(snapshot.conflicts, [])
})

test('question.toggleSelection (space) never resolves as a host action', () => {
  // Plan §15: the component action's default key is host-isolated — the
  // host effective keymap must never resolve a raw space to it (or to
  // anything else); the QuestionFlow's ownsFixedKey/component-keymap own
  // it while the flow holds the seat.
  const km = keymap()
  const context = taskContext()
  assert.equal(km.resolve(' ', context), undefined)
  assert.equal(km.resolve('\x1b[32;1u', context), undefined) // Kitty CSI-u space
})

test('a conflict deactivates only the shared key, reports both actions and preserves unrelated routes', () => {
  const km = keymap({ userBindings: {
    'app.history.search': ['ctrl+r', 'ctrl+shift+r'],
    'app.todo.toggle': 'ctrl+r',
    'app.input.steer': 'ctrl+x',
  } })
  assert.equal(km.resolve('\x12', editorContext), undefined)
  assert.equal(km.resolve('\x1b[114;6u', editorContext)?.action, 'app.history.search')
  assert.equal(km.resolve('\x18', editorContext)?.action, 'app.input.steer')
  assert.equal(km.resolve('\x13', editorContext), undefined)
  assert.equal(km.resolve('\x14', editorContext), undefined, 'no fabricated Todo fallback')
  assert.deepEqual(km.keysFor('app.history.search'), ['ctrl+shift+r'])
  assert.deepEqual(km.keysFor('app.todo.toggle'), [])
  const conflicts = km.snapshot().conflicts
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0]!.key, 'ctrl+r')
  assert.deepEqual(new Set(conflicts[0]!.actions.map(action => action.action)),
    new Set(['app.history.search', 'app.todo.toggle']))
  assert.ok(km.diagnosticsList().some(message => message.includes('conflict')))
})

test('capturing scopes do not overlap other seats; host scopes can conflict', () => {
  assert.ok(scopesOverlap('editor', 'agent-running'))
  assert.ok(scopesOverlap('global', 'editor'))
  assert.ok(scopesOverlap('question', 'question'))
  assert.ok(!scopesOverlap('question', 'tasks'))
  assert.ok(!scopesOverlap('search', 'viewer'))
  assert.ok(!scopesOverlap('editor', 'question'))
  assert.ok(!scopesOverlap('agent-running', 'search'))
})

test('a user chord on a fixed overlay key is legal outside the overlay', () => {
  const km = keymap({ userBindings: { 'app.todo.toggle': 'shift+enter' } })
  assert.equal(km.snapshot().conflicts.length, 0)
  assert.equal(km.resolve('\x1b[13;2u', editorContext)?.action, 'app.todo.toggle')
})
