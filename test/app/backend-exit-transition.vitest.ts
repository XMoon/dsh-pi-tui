/**
 * The transient daemon-to-direct exit-transition intent: the ONE transient user-conversion intent.
 *
 * Evidence level: decision-rule contract (L3). These tests prove the intent is
 * set ONLY by a verified `daemon → direct` save made by a process still running
 * the daemon backend, cleared by a verified reverse save, and never faked by a
 * same-value confirm, a failed/unknown outcome, or a Direct-process save. The
 * full source→decision→sink chain (Settings verified write → intent → exit
 * owner ask) is exercised by `test/app/lifecycle.vitest.ts`.
 * @module @xmoon76/dsh-pi-tui/backend-exit-transition.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { classifyBackendExitTransition } from '../../src/tui/commands/settings.ts'

test('a verified daemon→direct save by the running Daemon Client grants the intent', () => {
  assert.equal(classifyBackendExitTransition('daemon', 'direct', 'remote'), 'daemon-to-direct')
})

test('a Direct-process save never grants the intent (the current backend stays Direct)', () => {
  assert.equal(classifyBackendExitTransition('daemon', 'direct', 'direct'), 'none')
})

test('a verified direct→daemon reverse save clears the intent', () => {
  assert.equal(classifyBackendExitTransition('direct', 'daemon', 'remote'), 'clear')
  assert.equal(classifyBackendExitTransition('direct', 'daemon', 'direct'), 'clear')
})

test('a same-value confirm never changes the intent', () => {
  assert.equal(classifyBackendExitTransition('daemon', 'daemon', 'remote'), 'none')
  // An env-override Daemon with an already-Direct Profile is not a conversion.
  assert.equal(classifyBackendExitTransition('direct', 'direct', 'remote'), 'none')
  assert.equal(classifyBackendExitTransition('direct', 'direct', 'direct'), 'none')
})
