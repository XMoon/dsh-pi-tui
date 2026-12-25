/** Host-owned dynamic footer instruction tests. */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { resolveFooterInstruction } from '../../src/tui/footer/instruction.ts'

test('exit confirmation instruction uses the effective key label', () => {
  for (const label of ['Ctrl+C', 'Ctrl+D', 'Ctrl+X', 'Leader X']) {
    const instruction = resolveFooterInstruction({
      exitConfirmKeyLabel: label,
      leaderHint: 'Leader T',
    })
    assert.deepEqual(instruction, {
      id: 'exit-confirm',
      text: [
        { text: 'Press ' },
        { text: label, emphasis: 'strong' },
        { text: ' again to exit' },
      ],
      priority: 100,
    })
  }
})

test('side surfaces show the exit confirmation and the leader hint', () => {
  const armed = resolveFooterInstruction({
    exitConfirmKeyLabel: 'Ctrl+C',
    leaderHint: 'Leader T',
  })
  assert.equal(armed?.id, 'exit-confirm', 'the armed exit confirmation outranks the leader hint')
  const leader = resolveFooterInstruction({ leaderHint: 'Leader T' })
  assert.equal(leader?.id, 'leader-which-key', 'a pending leader sequence shows its which-key hint')
})

test('a continuable subagent viewer suppresses the exit confirmation but keeps the leader hint', () => {
  assert.equal(resolveFooterInstruction({
    exitConfirmKeyLabel: 'Ctrl+D',
    suppressExitConfirm: true,
  }), undefined)
  assert.deepEqual(resolveFooterInstruction({
    exitConfirmKeyLabel: 'Ctrl+D',
    suppressExitConfirm: true,
    leaderHint: 'Leader T',
  }), {
    id: 'leader-which-key',
    text: [{ text: 'Leader T' }],
    priority: 90,
  })
})

test('a read-only subagent viewer suppresses both the exit confirmation and the leader hint', () => {
  assert.equal(resolveFooterInstruction({
    exitConfirmKeyLabel: 'Ctrl+D',
    suppressExitConfirm: true,
    leaderHint: 'Leader T',
    suppressLeaderHint: true,
  }), undefined)
  assert.deepEqual(resolveFooterInstruction({
    leaderHint: 'Leader T',
    suppressLeaderHint: true,
  }), undefined)
})

test('leader hint remains the fallback when no exit confirmation is armed', () => {
  assert.deepEqual(resolveFooterInstruction({
    leaderHint: 'Leader T',
  }), {
    id: 'leader-which-key',
    text: [{ text: 'Leader T' }],
    priority: 90,
  })
})
