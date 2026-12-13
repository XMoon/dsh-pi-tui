/**
 * OSC 7501 program-status encoding and pure projection (plan §2/§4.2/§6.1).
 *
 * L1 client semantics only: byte-exact wire sequences, the closed record
 * vocabulary, the running/phase/agentInputWait/settled projection and the
 * semantic dedupe key. No Host, no terminal, no I/O.
 * @module @xmoon76/dsh-pi-tui/program-status-osc7501.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  deriveProgramStatus,
  sameProgramStatus,
} from '../../src/tui/terminal/program-status.ts'
import type { RunPhase } from '../../src/domain/status/types.ts'
import type { TerminalProgressOutcome } from '../../src/domain/terminal-progress/settings.ts'






test('a non-running Agent never reports blocked, however the phase looks', () => {
  const settledCases: TerminalProgressOutcome[] = ['idle', 'done', 'error']
  for (const settled of settledCases) {
    for (const phase of ['idle', 'working', 'waiting-approval', 'waiting-question', 'compacting'] as RunPhase[]) {
      assert.deepEqual(deriveProgramStatus(false, phase, true, settled), { state: settled },
        `not running + ${phase} + wait must stay ${settled}`)
    }
  }
})



test('the dedupe key compares the full semantic record (state + kind)', () => {
  assert.equal(sameProgramStatus({ state: 'working' }, { state: 'working' }), true)
  assert.equal(sameProgramStatus({ state: 'idle' }, { state: 'done' }), false)
  assert.equal(sameProgramStatus({ state: 'blocked', kind: 'permission' }, { state: 'blocked', kind: 'question' }), false,
    'a blocked kind switch is a NEW record')
  assert.equal(sameProgramStatus({ state: 'blocked', kind: 'question' }, { state: 'blocked', kind: 'question' }), true)
  assert.equal(sameProgramStatus({ state: 'clear' }, { state: 'clear' }), true)
  assert.equal(sameProgramStatus({ state: 'clear' }, { state: 'idle' }), false)
})
