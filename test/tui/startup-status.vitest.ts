import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createStartupStatus } from '../../src/tui/startup/status.ts'

test('the startup hint overwrites one terminal line and erases only while it owns the row', () => {
  const writes: string[] = []
  // An output seam without isTTY retains the documented interactive default.
  const status = createStartupStatus({ write: (text) => { writes.push(text) } })
  status.clear()
  assert.deepEqual(writes, [], 'an unclaimed row must not be erased')
  status.show('Resuming session…')
  status.show('Preparing conversation…')
  status.clear()
  status.clear()
  assert.deepEqual(writes, [
    '\r\x1b[2KResuming session…',
    '\r\x1b[2KPreparing conversation…',
    '\r\x1b[2K',
  ])
  status.show('Starting DSH…')
  status.clear()
  assert.deepEqual(writes.slice(3), ['\r\x1b[2KStarting DSH…', '\r\x1b[2K'])
})

test('non-TTY output is completely silent', () => {
  const writes: string[] = []
  const status = createStartupStatus({ isTTY: false, write: (text) => { writes.push(text) } })
  status.show('Resuming session…')
  status.show('Preparing conversation…')
  status.clear()
  assert.deepEqual(writes, [], 'a pipe / CI must never see the status')
})

test('a throwing show is contained and still claims the row', () => {
  // The seam has no never-throws contract, and the helper is called from an
  // AbortSignal listener and the terminal startup-failure root, where a throw
  // would become an uncaughtException or block teardown/exit.
  const writes: string[] = []
  let healthy = false
  const status = createStartupStatus({
    isTTY: true,
    write: (text) => {
      writes.push(text)
      if (!healthy) throw new Error('stream exploded')
    },
  })
  assert.doesNotThrow(() => status.show('Starting DSH…'), 'show must contain a throwing write')
  healthy = true
  assert.doesNotThrow(() => status.clear(), 'clear must contain a throwing write')
  assert.deepEqual(writes, ['\r\x1b[2KStarting DSH…', '\r\x1b[2K'],
    'the failed show still claimed the row, so the clear erases it')
})

test('an exhausted erase disables the instance so no later clear touches the log line', () => {
  const writes: string[] = []
  let healthy = false
  let eraseAttempts = 0
  const status = createStartupStatus({
    isTTY: true,
    write: (text) => {
      writes.push(text)
      if (!healthy && text === '\r\x1b[2K') {
        eraseAttempts += 1
        throw new Error('erase exploded')
      }
    },
  })
  status.show('Starting DSH…')
  assert.doesNotThrow(() => status.clear(), 'an exhausted clear is still contained')
  assert.equal(eraseAttempts, 2, 'the bounded retry is two attempts, never a spin')

  // The stream recovers AFTER the caller wrote its failure line: the instance
  // gave up on the row and must not erase that line.
  healthy = true
  status.clear()
  status.show('Preparing conversation…')
  assert.deepEqual(writes, ['\r\x1b[2KStarting DSH…', '\r\x1b[2K', '\r\x1b[2K'],
    'a disabled instance never writes again')
})
