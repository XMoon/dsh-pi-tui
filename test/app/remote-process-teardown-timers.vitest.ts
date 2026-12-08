/**
 * The local transport must release losing hang deadlines on normal and failed
 * teardown; a hung dependency must not keep the Client waiting indefinitely.
 * This uses controlled dependencies and native fake timers, not OS-exit proof.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import WebSocket from 'ws'
import {
  closeRemainingSockets,
  disposeFiberWithinDeadline,
} from '../../src/app/remote-process/local-transport.ts'

const diag = { debug: () => {} } as never

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => { vi.useRealTimers() })

/** One structural socket whose close is either asynchronous or never. */
function fakeSocket(close: 'async' | 'never'): WebSocket {
  const listeners: Array<() => void> = []
  const socket = {
    readyState: WebSocket.OPEN as number,
    terminate(): void {
      if (close === 'never') return
      setImmediate(() => {
        socket.readyState = WebSocket.CLOSED
        for (const listener of listeners) listener()
      })
    },
    once(event: string, listener: () => void): void {
      if (event === 'close') listeners.push(listener)
    },
  }
  return socket as unknown as WebSocket
}

test('a socket that closes early releases the losing deadline', async () => {
  const socket = fakeSocket('async')
  await closeRemainingSockets(new Set([socket]), diag)
  assert.equal(socket.readyState, WebSocket.CLOSED)
  assert.equal(vi.getTimerCount(), 0)
})

test('a hung socket close settles only at its bounded deadline', async () => {
  const socket = fakeSocket('never')
  let settled = false
  const closing = closeRemainingSockets(new Set([socket]), diag, 20)
    .then(() => { settled = true })
  await vi.advanceTimersByTimeAsync(19)
  assert.equal(settled, false)
  await vi.advanceTimersByTimeAsync(1)
  await closing
  assert.equal(socket.readyState, WebSocket.OPEN, 'the timeout is not evidence of socket closure')
  assert.equal(vi.getTimerCount(), 0)
})

test('a settled Fiber releases the losing deadline', async () => {
  await disposeFiberWithinDeadline({ dispose: async () => undefined }, 'gateway', diag)
  assert.equal(vi.getTimerCount(), 0)
})

test('a rejected Fiber preserves the error and releases the deadline', async () => {
  const failure = new Error('fiber dispose failed')
  await assert.rejects(
    disposeFiberWithinDeadline({ dispose: async () => { throw failure } }, 'connection', diag),
    error => error === failure,
  )
  assert.equal(vi.getTimerCount(), 0)
})

test('a hung Fiber fails at the deadline and releases it', async () => {
  let settled = false
  const disposing = disposeFiberWithinDeadline({ dispose: () => new Promise<never>(() => {}) }, 'typert', diag, 20)
  const rejected = assert.rejects(disposing, /local transport: typert disposal timed out/u)
    .then(() => { settled = true })
  await vi.advanceTimersByTimeAsync(19)
  assert.equal(settled, false)
  await vi.advanceTimersByTimeAsync(1)
  await rejected
  assert.equal(vi.getTimerCount(), 0)
})
