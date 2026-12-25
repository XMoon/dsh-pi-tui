/**
 * The local WebSocket carrier accepts the authenticated Host's bound origin
 * (including a concrete LAN or IPv6 bind) and refuses every other origin.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/local-transport-bound-origin
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { isBoundHostWebSocketUrl } from '../../src/app/remote-process/local-transport.ts'

test('the local transport accepts a WebSocket on the bound host and port only', () => {
  assert.equal(isBoundHostWebSocketUrl('http://127.0.0.1:3081', 'ws://127.0.0.1:3081/api/remote.mux'), true)
  assert.equal(isBoundHostWebSocketUrl('http://192.168.1.4:3081', 'ws://192.168.1.4:3081/api/remote.mux'), true)
  assert.equal(isBoundHostWebSocketUrl('http://[::1]:3081', 'ws://[::1]:3081/api/remote.mux'), true)
  for (const [origin, url] of [
    ['http://127.0.0.1:3081', 'ws://127.0.0.1:3082/api/remote.mux'],
    ['http://127.0.0.1:3081', 'ws://localhost:3081/api/remote.mux'],
    ['http://127.0.0.1:3081', 'wss://127.0.0.1:3081/api/remote.mux'],
    ['http://127.0.0.1:3081', 'ws://user:pass@127.0.0.1:3081/api/remote.mux'],
    ['http://[::1]:3081', 'ws://127.0.0.1:3081/api/remote.mux'],
    ['http://192.168.1.4:3081', 'ws://192.168.1.5:3081/api/remote.mux'],
    ['http://127.0.0.1:3081', 'not a url'],
    ['not a url', 'ws://127.0.0.1:3081/api/remote.mux'],
  ] as const) {
    assert.equal(isBoundHostWebSocketUrl(origin, url), false, `${origin} -> ${url}`)
  }
})
