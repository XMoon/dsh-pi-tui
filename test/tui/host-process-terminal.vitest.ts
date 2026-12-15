import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HostProcessTerminal } from '../../src/tui/terminal/process-terminal.ts'

interface FakeStdin {
  isRaw: boolean
  _readableState: { reading: boolean }
  _handle: { reading: boolean; readStop: () => number }
  setRawMode: (value: boolean) => FakeStdin
  pause: () => FakeStdin
  resume: () => FakeStdin
  setEncoding: () => FakeStdin
  on: () => FakeStdin
  removeListener: () => FakeStdin
  isPaused: () => boolean
}

function withFakeStdin(
  platform: NodeJS.Platform,
  reading: boolean,
  body: (stdin: FakeStdin, calls: string[]) => void,
): void {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin')
  const stdoutWrite = process.stdout.write
  const calls: string[] = []
  const stdin: FakeStdin = {
    isRaw: false,
    _readableState: { reading },
    _handle: {
      reading,
      readStop: () => {
        calls.push('readStop')
        return 0
      },
    },
    setRawMode(value) {
      calls.push(`setRawMode:${String(value)}`)
      this.isRaw = value
      return this
    },
    pause() {
      calls.push('pause')
      return this
    },
    resume() {
      calls.push('resume')
      return this
    },
    setEncoding() {
      return this
    },
    on() {
      return this
    },
    removeListener() {
      return this
    },
    isPaused() {
      return false
    },
  }
  Object.defineProperty(process, 'platform', { ...platformDescriptor, value: platform, configurable: true })
  Object.defineProperty(process, 'stdin', { configurable: true, enumerable: stdinDescriptor?.enumerable ?? true, value: stdin })
  process.stdout.write = (() => true) as typeof process.stdout.write
  try {
    body(stdin, calls)
  } finally {
    process.stdout.write = stdoutWrite
    if (stdinDescriptor !== undefined) Object.defineProperty(process, 'stdin', stdinDescriptor)
    if (platformDescriptor !== undefined) Object.defineProperty(process, 'platform', platformDescriptor)
  }
}

test('Windows terminal stop stops the active stdin read before restoring raw mode', () => {
  withFakeStdin('win32', true, (stdin, calls) => {
    const terminal = new HostProcessTerminal()
    terminal.stop()
    assert.deepEqual(calls, ['readStop', 'pause', 'setRawMode:false'])
    assert.equal(stdin._handle.reading, false)
    assert.equal(stdin._readableState.reading, false)
  })
})

test('Windows terminal stop leaves an inactive stdin read untouched', () => {
  withFakeStdin('win32', false, (stdin, calls) => {
    const terminal = new HostProcessTerminal()
    terminal.stop()
    assert.deepEqual(calls, ['pause', 'setRawMode:false'])
    assert.equal(stdin._handle.reading, false)
  })
})

test('non-Windows terminal stop does not touch the stdin read handle', () => {
  withFakeStdin('linux', true, (stdin, calls) => {
    const terminal = new HostProcessTerminal()
    terminal.stop()
    assert.deepEqual(calls, ['pause', 'setRawMode:false'])
    assert.equal(stdin._handle.reading, true)
    assert.equal(stdin._readableState.reading, true)
  })
})
