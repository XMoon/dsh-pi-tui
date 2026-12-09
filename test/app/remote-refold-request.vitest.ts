/**
 * S3-R0: the window-reconcile request fold — a `paging` wakeup (older history
 * became visible) must not re-measure the context, a `recovery` must, and a
 * recovery always wins over a pending paging request.
 *
 * @module @xmoon76/dsh-pi-tui/remote-refold-request.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  IDLE_REMOTE_REFOLD_REQUEST,
  requestRemoteRefold,
} from '../../src/app/bootstrap/remote-refold-request.ts'

test('a paging request never measures, a recovery always does', () => {
  assert.deepEqual(requestRemoteRefold(IDLE_REMOTE_REFOLD_REQUEST, 'paging'),
    { pending: true, measure: false }, 'a prepend paging wakeup must not measure')
  assert.deepEqual(requestRemoteRefold(IDLE_REMOTE_REFOLD_REQUEST, 'recovery'),
    { pending: true, measure: true }, 'a recovery wakeup measures')
  assert.deepEqual(requestRemoteRefold(IDLE_REMOTE_REFOLD_REQUEST, undefined),
    { pending: true, measure: true }, 'an unlabelled wakeup measures')
})

test('a recovery escalates a pending paging request and paging never downgrades one', () => {
  const paging = requestRemoteRefold(IDLE_REMOTE_REFOLD_REQUEST, 'paging')
  assert.deepEqual(requestRemoteRefold(paging, 'recovery'), { pending: true, measure: true },
    'a recovery arriving while a paging reconcile is pending must measure it')
  const recovery = requestRemoteRefold(IDLE_REMOTE_REFOLD_REQUEST, 'recovery')
  assert.deepEqual(requestRemoteRefold(recovery, 'paging'), { pending: true, measure: true },
    'a paging request must not downgrade a pending recovery')
  assert.deepEqual(requestRemoteRefold(paging, 'paging'), { pending: true, measure: false },
    'paging stays measurement-free')
  assert.deepEqual(IDLE_REMOTE_REFOLD_REQUEST, { pending: false, measure: true },
    'the consumed/reset state allows the next unlabelled wakeup to measure')
})
