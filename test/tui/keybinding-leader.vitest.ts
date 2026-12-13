/**
 * The leader / multi-key sequence contract (plan §6 M6): pending prefix
 * state, timeout, ambiguous prefix, cancel, paste/typing isolation, and
 * focus-transition cancellation.
 * @module @xmoon76/dsh-pi-tui/keybinding-leader.test
 */

import assert from 'node:assert/strict'
import { test, onTestFinished, vi } from 'vitest'
import { HostKeybindingManager } from '../../src/tui/keybindings/manager.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { LeaderStateMachine } from '../../src/tui/keybindings/leader.ts'
import type { LeaderBinding, LeaderConfig } from '../../src/tui/keybindings/types.ts'

const CONFIG: LeaderConfig = { key: 'ctrl+x', timeoutMs: 1000 }
const BINDINGS: readonly LeaderBinding[] = [
  { action: 'app.tasks.open', key: 't' },
  { action: 'app.history.search', key: 'r' },
]

function createMachine(
  config: LeaderConfig = CONFIG,
  bindings: readonly LeaderBinding[] = BINDINGS,
): { machine: LeaderStateMachine; activated: string[]; activatedKeys: string[]; stateChanges: () => number } {
  const activated: string[] = []
  const activatedKeys: string[] = []
  let stateChanges = 0
  const machine = new LeaderStateMachine(config, bindings, {
    onActivate: (action, key) => { activated.push(action); activatedKeys.push(key); return true },
    onStateChange: () => { stateChanges += 1 },
  })
  // The counter is exposed as a GETTER — a by-value copy would freeze at 0
  // (the AGENTS.md mutable-counter trap).
  onTestFinished(() => machine.dispose())
  return { machine, activated, activatedKeys, stateChanges: () => stateChanges }
}

test('idle: the leader key arms the pending state', () => {
  const { machine, stateChanges } = createMachine()
  assert.equal(machine.pending, false)
  const result = machine.feed('\x18') // ctrl+x
  assert.deepEqual(result, { kind: 'consumed' })
  assert.equal(machine.pending, true)
  assert.ok(stateChanges() >= 1)
})

test('idle: Kitty repeat/release artifacts are consumed without arming', () => {
  const { machine, stateChanges } = createMachine()
  assert.deepEqual(machine.feed('\x1b[120;5:2u'), { kind: 'consumed' })
  assert.deepEqual(machine.feed('\x1b[120;5:3u'), { kind: 'consumed' })
  assert.equal(machine.pending, false)
  assert.equal(stateChanges(), 0, 'protocol artifacts must not repaint which-key state')
})

test('idle: other keys pass through', () => {
  const { machine } = createMachine()
  assert.deepEqual(machine.feed('a'), { kind: 'passed' })
  assert.equal(machine.pending, false)
})

test('a completing key activates the bound action', () => {
  const { machine, activated, activatedKeys } = createMachine()
  machine.feed('\x18') // leader
  const result = machine.feed('t')
  assert.deepEqual(result, { kind: 'activated', action: 'app.tasks.open', consumed: true })
  assert.deepEqual(activated, ['app.tasks.open'])
  assert.deepEqual(activatedKeys, ['t'])
  assert.equal(machine.pending, false)
})

test('a DECLINED action activation reports consumed: false (the key falls through)', () => {
  // Review finding: the leader machine must not unconditionally consume a
  // completing key when the dispatched action DECLINES (e.g. pasteMedia
  // without a clipboard handler) — the app only consumes when
  // onActivate returns true, mirroring the direct-key resolver contract.
  const bindings: LeaderBinding[] = [{ action: 'app.clipboard.pasteMedia', key: 'p' }]
  const machine = new LeaderStateMachine(CONFIG, bindings, {
    onActivate: () => false,
    onStateChange: () => {},
  })
  onTestFinished(() => machine.dispose())
  machine.feed('\x18') // leader
  const result = machine.feed('p')
  assert.deepEqual(result, { kind: 'activated', action: 'app.clipboard.pasteMedia', consumed: false })
  assert.equal(machine.pending, false)
})

test('a non-matching key cancels the pending state and passes through', () => {
  const { machine, activated } = createMachine()
  machine.feed('\x18')
  const result = machine.feed('z')
  assert.deepEqual(result, { kind: 'cancelled-pass' })
  assert.equal(machine.pending, false)
  assert.deepEqual(activated, [])
})

test('Esc cancels the pending state and is consumed', () => {
  const { machine } = createMachine()
  machine.feed('\x18')
  const result = machine.feed('\x1b') // escape
  assert.deepEqual(result, { kind: 'cancelled-consume' })
  assert.equal(machine.pending, false)
})

test('a paste burst cancels the pending state and passes the text through', () => {
  const { machine } = createMachine()
  machine.feed('\x18')
  const result = machine.feed('hello world')
  assert.deepEqual(result, { kind: 'cancelled-pass' })
  assert.equal(machine.pending, false)
})

test('protocol artifacts (release/repeat) are ignored while pending', () => {
  const { machine } = createMachine()
  machine.feed('\x18')
  // A release of the leader key must not cancel the sequence it armed.
  assert.deepEqual(machine.feed('\x1b[120;5:3u'), { kind: 'consumed' }) // ctrl+x release (CSI-u)
  assert.equal(machine.pending, true)
})

test('the manager timeout override expires an armed sequence at its actual deadline', () => {
  vi.useFakeTimers()
  const activated: string[] = []
  const manager = new HostKeybindingManager({
    leaderTimeoutMs: 777,
    onLeaderActivate: action => { activated.push(action); return true },
  })
  try {
    manager.setUserConfiguration(parseUserKeybindings({
      leader: 'ctrl+x',
      bindings: { 'app.transcript.toggleFullscreen': '<leader>n' },
    }, { leaderTimeoutMs: 1500 }))
    const machine = manager.leaderMachine()!
    assert.ok(machine)
    assert.deepEqual(machine.feed('\x18'), { kind: 'consumed' })
    vi.advanceTimersByTime(776)
    assert.equal(machine.pending, true)
    vi.advanceTimersByTime(1)
    assert.equal(machine.pending, false)
    assert.deepEqual(machine.feed('n'), { kind: 'passed' })
    assert.deepEqual(activated, [])
    machine.feed('\x18')
    assert.deepEqual(machine.feed('n'), {
      kind: 'activated', action: 'app.transcript.toggleFullscreen', consumed: true,
    })
    assert.deepEqual(activated, ['app.transcript.toggleFullscreen'])
  } finally {
    manager.dispose()
    vi.useRealTimers()
  }
})

test('no leader key: everything passes through', () => {
  const { machine } = createMachine({ key: undefined, timeoutMs: 1000 })
  assert.deepEqual(machine.feed('\x18'), { kind: 'passed' })
  assert.equal(machine.pending, false)
})

test('focus-transition cancellation via cancel()', () => {
  const { machine, stateChanges } = createMachine()
  machine.feed('\x18')
  assert.equal(machine.pending, true)
  machine.cancel()
  assert.equal(machine.pending, false)
  assert.ok(stateChanges() >= 2)
  // Cancel is idempotent.
  machine.cancel()
})

test('dispose clears the timer and makes the machine inert', () => {
  const { machine } = createMachine()
  machine.feed('\x18')
  machine.dispose()
  assert.equal(machine.pending, false)
  assert.deepEqual(machine.feed('t'), { kind: 'passed' })
})