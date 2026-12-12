/**
 * The Client-local request-zone sampler (`client/time-zone.ts`): the sending
 * TUI process reports the zone ONE human prompt carries, in the strict profile
 * the Host's `time-context` request reader enforces on a durable
 * `UserMessage.source.clientTimeZone`.
 *
 * Every case controls the ambient `TZ` (or the runtime `Intl` itself) instead
 * of depending on the machine's zone, so the assertions are the sampler's
 * contract, never the CI host's locale.
 * @module @xmoon76/dsh-pi-tui/client-time-zone.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { clientTimeZone } from '../../src/client/time-zone.ts'

/** Run `body` with the process zone set to `zone`, always restoring the prior one. */
function withProcessZone<T>(zone: string, body: () => T): T {
  const previous = process.env.TZ
  process.env.TZ = zone
  try {
    return body()
  } finally {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  }
}

test('samples the process zone of THIS send', () => {
  assert.equal(withProcessZone('Asia/Shanghai', () => clientTimeZone()), 'Asia/Shanghai')
  assert.equal(withProcessZone('UTC', () => clientTimeZone()), 'UTC')
})

test('refuses a reported zone the reader would reject instead of sending it', () => {
  // `TZ=GMT` makes Node report the offset-only `+00:00`: writing it to the
  // durable source would make the Host's request reader throw inside the
  // time-context pre-step, so the send must be refused here instead.
  assert.throws(() => withProcessZone('GMT', () => clientTimeZone()), /unusable time zone/u)
})
