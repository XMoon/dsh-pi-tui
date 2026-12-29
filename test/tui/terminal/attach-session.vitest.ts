import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import type { RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
import type {
  TerminalEnvironment,
  TerminalFrame,
  TerminalInput,
  WebTerminalId,
  WebTerminalInfo,
} from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { TerminalPort } from '../../../src/runtime/terminal-port.ts'
import {
  TERMINAL_ATTACH_DETACH_CHORD_LABEL,
  TERMINAL_ATTACH_HAND_BACK_CHORD_LABEL,
} from '../../../src/tui/keybindings/hints.ts'
import {
  isTerminalProtocolReply,
  runTerminalAttach,
  type TerminalAttachInput,
  type TerminalAttachOutput,
  type TerminalAttachResult,
} from '../../../src/tui/terminal/attach-session.ts'

const TERMINAL_ID = 'terminal-1' as WebTerminalId

class FakeStdin implements TerminalAttachInput {
  isTTY = true
  rawMode = false
  readonly setRawCalls: boolean[] = []
  resumed = 0
  paused = 0
  private readonly listeners = new Set<(chunk: string | Buffer) => void>()

  setRawMode(mode: boolean): void {
    this.rawMode = mode
    this.setRawCalls.push(mode)
  }

  resume(): void {
    this.resumed += 1
  }

  pause(): void {
    this.paused += 1
  }

  on(_event: 'data', listener: (chunk: string | Buffer) => void): unknown {
    this.listeners.add(listener)
    return this
  }

  off(_event: 'data', listener: (chunk: string | Buffer) => void): unknown {
    this.listeners.delete(listener)
    return this
  }

  emitData(chunk: string | Buffer): void {
    for (const listener of [...this.listeners]) listener(chunk)
  }

  listenerCount(): number {
    return this.listeners.size
  }
}

class FakeStdout implements TerminalAttachOutput {
  isTTY = true
  columns?: number
  rows?: number
  readonly writes: string[] = []
  private readonly listeners = new Set<() => void>()

  constructor(columns = 80, rows = 24) {
    this.columns = columns
    this.rows = rows
  }

  write(data: string): unknown {
    this.writes.push(data)
    return true
  }

  on(_event: 'resize', listener: () => void): unknown {
    this.listeners.add(listener)
    return this
  }

  off(_event: 'resize', listener: () => void): unknown {
    this.listeners.delete(listener)
    return this
  }

  emitResize(columns: number, rows: number): void {
    this.columns = columns
    this.rows = rows
    for (const listener of [...this.listeners]) listener()
  }

  listenerCount(): number {
    return this.listeners.size
  }

  text(): string {
    return this.writes.join('')
  }
}

type QueueItem =
  | { readonly kind: 'frame'; readonly frame: TerminalFrame }
  | { readonly kind: 'done' }
  | { readonly kind: 'error'; readonly error: unknown }

class FakeAttachStream implements RemoteStreamHandle<TerminalFrame, TerminalInput> {
  readonly sent: TerminalInput[] = []
  disposeCalls = 0
  private readonly queue: QueueItem[] = []
  private wake: (() => void) | undefined

  push(frame: TerminalFrame): void {
    this.queue.push({ kind: 'frame', frame })
    this.release()
  }

  finish(): void {
    this.queue.push({ kind: 'done' })
    this.release()
  }

  fail(error: unknown): void {
    this.queue.push({ kind: 'error', error })
    this.release()
  }

  send(item: TerminalInput): void {
    this.sent.push(item)
  }

  end(): void {}

  dispose(): void {
    this.disposeCalls += 1
    this.finish()
  }

  [Symbol.asyncIterator](): AsyncIterator<TerminalFrame> {
    return {
      next: async () => {
        while (this.queue.length === 0) {
          await new Promise<void>((resolve) => {
            this.wake = resolve
          })
        }
        const item = this.queue.shift()!
        if (item.kind === 'error') throw item.error
        if (item.kind === 'done') return { done: true, value: undefined }
        return { done: false, value: item.frame }
      },
    }
  }

  private release(): void {
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }
}

function terminalInfo(overrides: Partial<WebTerminalInfo> = {}): WebTerminalInfo {
  return {
    id: TERMINAL_ID,
    title: 'Build',
    shell: { path: '/bin/sh', args: [], name: 'sh' },
    cwd: '/workspace',
    cols: 80,
    rows: 23,
    state: 'running',
    exitCode: null,
    origin: 'agent',
    control: 'agent',
    ...overrides,
  }
}

function environment(overrides: Partial<TerminalEnvironment> = {}): TerminalEnvironment {
  return {
    cwd: '/workspace',
    maxInputBytes: 4096,
    maxBufferedBytes: 8192,
    maxCols: 120,
    maxRows: 40,
    scrollback: 1000,
    ...overrides,
  }
}

function createFixture(options: {
  readonly columns?: number
  readonly rows?: number
  readonly env?: Partial<TerminalEnvironment>
  readonly stdinTTY?: boolean
  readonly stdoutTTY?: boolean
  readonly signal?: AbortSignal
} = {}) {
  const stdin = new FakeStdin()
  const stdout = new FakeStdout(options.columns ?? 80, options.rows ?? 24)
  stdin.isTTY = options.stdinTTY ?? true
  stdout.isTTY = options.stdoutTTY ?? true
  let stream: FakeAttachStream | undefined
  let attachCalls = 0
  let closeCalls = 0
  const port: TerminalPort = {
    environment: async () => environment(options.env),
    shells: async () => [],
    list: async () => [],
    create: async () => terminalInfo(),
    watch: () => { throw new Error('watch is not used by attach') },
    attach: () => {
      attachCalls += 1
      stream = new FakeAttachStream()
      return stream
    },
    handBack: async () => 'returned',
    close: async () => {
      closeCalls += 1
    },
    dispose: () => {},
  }
  const result = runTerminalAttach({
    port,
    sessionId: 'session-1',
    terminalId: TERMINAL_ID,
    stdin,
    stdout,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  return {
    stdin,
    stdout,
    port,
    result,
    getStream: () => stream,
    attachCalls: () => attachCalls,
    closeCalls: () => closeCalls,
  }
}

async function started(options: Parameters<typeof createFixture>[0] = {}) {
  const fixture = createFixture(options)
  await vi.waitFor(() => {
    assert.notEqual(fixture.getStream(), undefined, 'attach should open its stream')
  })
  return fixture
}

async function waitForScreen(fixture: Awaited<ReturnType<typeof started>>, screen: string): Promise<void> {
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes(screen), 'the snapshot screen should reach stdout')
  })
}

async function startWithInfo(
  options: Parameters<typeof createFixture>[0],
  info: WebTerminalInfo,
): Promise<{ readonly fixture: Awaited<ReturnType<typeof started>>; readonly stream: FakeAttachStream }> {
  const fixture = await started(options)
  const stream = fixture.getStream()!
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info, writable: true })
  await waitForScreen(fixture, 'READY')
  return { fixture, stream }
}

function assertTerminalRestored(fixture: Awaited<ReturnType<typeof started>>): void {
  assert.equal(fixture.stdin.rawMode, false, 'raw mode is restored')
  assert.equal(fixture.stdin.paused, 1, 'stdin is paused again')
  assert.equal(fixture.stdin.listenerCount(), 0, 'the data listener is removed')
  assert.equal(fixture.stdout.listenerCount(), 0, 'the resize listener is removed')
  const output = fixture.stdout.text()
  assert.ok(output.includes('\x1b[?2004l'), 'bracketed paste is disabled')
  assert.ok(output.includes('\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l'),
    'mouse tracking and focus reporting are disabled')
  assert.ok(output.includes('\x1b[?1l'), 'normal cursor keys are restored')
  assert.ok(output.includes('\x1b[<u'), 'Kitty keyboard flags are popped')
  assert.ok(output.includes('\x1b[>4;0m'), 'modifyOtherKeys is disabled')
  assert.ok(output.includes('\x1b[?7h'), 'autowrap is restored')
  assert.ok(output.includes('\x1b[?25h\x1b[0m\x1b[?1049l'),
    'cursor visibility, SGR and the main screen are restored')
}

function statusBars(fixture: Awaited<ReturnType<typeof started>>): string[] {
  return [...fixture.stdout.text().matchAll(/\x1b\[0;7m([^\x1b]*)\x1b\[K\x1b\[0m\x1b8/gu)]
    .map(match => match[1]!)
}

test('the status bar reserves the bottom row, reports rows-1 and redraws for info and resize', async () => {
  const fixture = await started({ columns: 80, rows: 24, env: { maxCols: 120, maxRows: 40 } })
  const stream = fixture.getStream()!
  const initial = fixture.stdout.text()
  assert.match(initial, /\x1b7\x1b\[1;23r\x1b\[24;1H\x1b\[0;7m/u)
  assert.match(initial, /\x1b\[K\x1b\[0m\x1b8\x1b\[H/u)
  assert.equal(statusBars(fixture).length, 1, 'the connecting bar is painted before the Host attach opens')
  assert.equal(statusBars(fixture)[0]!.includes(`DSH Terminal · ${TERMINAL_ID} · connecting…`), true)
  assert.equal(statusBars(fixture)[0]!.includes(`${TERMINAL_ATTACH_DETACH_CHORD_LABEL} detach`), true)

  const info = terminalInfo({ title: 'Agent term', origin: 'agent', control: 'user', rows: 24 })
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info, writable: true })
  await waitForScreen(fixture, 'READY')
  await vi.waitFor(() => {
    assert.deepEqual(stream.sent[0], { type: 'resize', sequence: 1, cols: 80, rows: 23 })
  })
  let bars = statusBars(fixture)
  assert.equal(bars.length, 2, 'snapshot redraws the bar with the live terminal identity')
  assert.ok(bars[1]!.includes('DSH Terminal · Agent term · agent (user control)'))
  assert.equal(bars[1]!.includes(`${TERMINAL_ATTACH_HAND_BACK_CHORD_LABEL} hand back · d detach`), true)

  fixture.stdout.emitResize(40, 10)
  await vi.waitFor(() => {
    assert.deepEqual(stream.sent[1], { type: 'resize', sequence: 2, cols: 40, rows: 9 })
  })
  bars = statusBars(fixture)
  assert.equal(bars.length, 3, 'a raw resize redraws the bar at the new width')
  assert.equal(visibleWidth(bars[2]!), 40)
  assert.ok(bars[2]!.startsWith(' '))
  assert.ok(bars[2]!.endsWith(`${TERMINAL_ATTACH_DETACH_CHORD_LABEL} detach `))
  assert.ok(bars[2]!.includes('…'), 'the left side truncates before the fixed detach label')
  assert.ok(fixture.stdout.text().includes('\x1b[1;9r\x1b[10;1H\x1b[0;7m'))

  stream.push({
    type: 'state',
    info: { ...info, title: 'Build', origin: 'user', control: 'user', rows: 10 },
    writable: true,
  })
  await vi.waitFor(() => {
    assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Build'))
    assert.equal(statusBars(fixture).at(-1)!.includes('agent (user control)'), false)
  })
  assert.equal(stream.sent.length, 2, 'a state redraw does not send an extra resize')

  fixture.stdout.emitResize(8, 6)
  await vi.waitFor(() => {
    assert.deepEqual(stream.sent[2], { type: 'resize', sequence: 3, cols: 8, rows: 5 })
  })
  bars = statusBars(fixture)
  assert.equal(bars.length, 5)
  assert.equal(visibleWidth(bars[4]!), 8)

  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
})

test('short terminals disable the status bar and report the full row count', async () => {
  const fixture = await started({ columns: 80, rows: 3 })
  const stream = fixture.getStream()!
  assert.equal(fixture.stdout.text().includes('\x1b[0;7m'), false, 'no status bar is painted')
  assert.equal(fixture.stdout.text().includes(`${TERMINAL_ATTACH_DETACH_CHORD_LABEL} detach`), false)
  const info = terminalInfo({ cols: 80, rows: 3 })
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info, writable: true })
  await waitForScreen(fixture, 'READY')
  assert.equal(stream.sent.filter(item => item.type === 'resize').length, 0,
    'a 3-row terminal reports rows=3 without DECSTBM')
  assert.equal(fixture.stdout.text().includes('\x1b[0;7m'), false)
  stream.push({ type: 'output', sequence: 2, data: '\x1b[2JAFTER-RESET' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('AFTER-RESET'))
  })
  assert.equal(fixture.stdout.text().includes('\x1b[0;7m'), false,
    'reset output never paints a status bar when it is disabled')
  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
})

test('the status bar redraws after reset output and state changes while ordinary output leaves it alone', async () => {
  const fixture = await started()
  const stream = fixture.getStream()!
  assert.equal(statusBars(fixture).length, 1)
  const info = terminalInfo()
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info, writable: true })
  await waitForScreen(fixture, 'READY')
  assert.equal(statusBars(fixture).length, 2)

  stream.push({ type: 'output', sequence: 2, data: 'PLAIN-OUTPUT' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('PLAIN-OUTPUT'))
  })
  assert.equal(statusBars(fixture).length, 2, 'ordinary output does not repaint the bar')

  stream.push({ type: 'output', sequence: 3, data: 'RESET-REGION\x1b[r' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('RESET-REGION'))
  })
  assert.equal(statusBars(fixture).length, 3, 'a scroll-region reset redraws the region and bar')
  stream.push({ type: 'output', sequence: 4, data: '\x1b[2JCLEAR-2J' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('CLEAR-2J'))
  })
  assert.equal(statusBars(fixture).length, 4, 'CSI 2J redraws the bar')
  stream.push({ type: 'output', sequence: 5, data: '\x1b[3JSCROLLBACK-3J' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('SCROLLBACK-3J'))
  })
  assert.equal(statusBars(fixture).length, 5, 'CSI 3J redraws the bar')
  stream.push({ type: 'output', sequence: 6, data: '\x1b[JERASE-DEFAULT' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('ERASE-DEFAULT'))
  })
  assert.equal(statusBars(fixture).length, 6, 'default CSI J (erase below) redraws the bar')
  stream.push({ type: 'output', sequence: 7, data: '\x1b[0JERASE-ZERO' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('ERASE-ZERO'))
  })
  assert.equal(statusBars(fixture).length, 7, 'explicit CSI 0J redraws the bar')

  stream.push({ type: 'state', info: { ...info, title: 'Renamed' }, writable: true })
  await vi.waitFor(() => {
    assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Renamed · agent (watching)'))
  })
  assert.equal(statusBars(fixture).length, 8, 'a running state frame redraws the bar')
  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
})

test('split reset control sequences redraw the bar only after the remote sequence completes', async () => {
  const fixture = await started()
  const stream = fixture.getStream()!
  const info = terminalInfo()
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info, writable: true })
  await waitForScreen(fixture, 'READY')
  assert.equal(statusBars(fixture).length, 2)

  stream.push({ type: 'output', sequence: 2, data: 'A\x1b[' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().endsWith('A\x1b['))
  })
  assert.equal(statusBars(fixture).length, 2, 'an incomplete CSI never triggers a bar injection')
  stream.push({ type: 'state', info: { ...info, title: 'Mid' }, writable: true })
  stream.push({ type: 'output', sequence: 3, data: '2JB' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('A\x1b[2JB'))
  })
  await vi.waitFor(() => {
    assert.equal(statusBars(fixture).length, 3)
  })
  assert.ok(fixture.stdout.text().includes('A\x1b[2JB\x1b7'),
    'the state redraw waits until the split CSI has completed')
  assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Mid · agent (watching)'))

  stream.push({ type: 'output', sequence: 4, data: 'C\x1b' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().endsWith('C\x1b'))
  })
  assert.equal(statusBars(fixture).length, 3)
  stream.push({ type: 'output', sequence: 5, data: '[1;22rD' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('C\x1b[1;22rD'))
  })
  await vi.waitFor(() => {
    assert.equal(statusBars(fixture).length, 4)
  })
  assert.ok(fixture.stdout.text().includes('C\x1b[1;22rD\x1b7'))

  stream.push({ type: 'output', sequence: 6, data: 'E\x1b[' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().endsWith('E\x1b['))
  })
  const beforeResize = statusBars(fixture).length
  fixture.stdout.emitResize(40, 10)
  assert.equal(statusBars(fixture).length, beforeResize,
    'a resize never injects the bar inside an unfinished CSI')
  assert.ok(fixture.stdout.text().endsWith('E\x1b['))
  stream.push({ type: 'output', sequence: 7, data: '2JF' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('E\x1b[2JF'))
  })
  await vi.waitFor(() => {
    assert.equal(statusBars(fixture).length, beforeResize + 1)
  })
  assert.ok(fixture.stdout.text().includes('E\x1b[2JF\x1b7'))
  assert.equal(visibleWidth(statusBars(fixture).at(-1)!), 40)

  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
})

test('redraws stay outside unfinished escape, OSC and control-string sequences', async () => {
  const fixture = await started()
  const stream = fixture.getStream()!
  const info = terminalInfo()
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info, writable: true })
  await waitForScreen(fixture, 'READY')
  assert.equal(statusBars(fixture).length, 2)

  stream.push({ type: 'output', sequence: 2, data: 'G\x1b[2J\x1b[' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().endsWith('G\x1b[2J\x1b['))
  })
  assert.equal(statusBars(fixture).length, 2,
    'a completed reset defers its bar while a trailing CSI is unfinished')
  stream.push({ type: 'output', sequence: 3, data: '?25lH' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('G\x1b[2J\x1b[?25lH'))
  })
  await vi.waitFor(() => {
    assert.equal(statusBars(fixture).length, 3)
  })
  assert.ok(fixture.stdout.text().includes('G\x1b[2J\x1b[?25lH\x1b7'))

  stream.push({ type: 'output', sequence: 4, data: 'O\x1b]0;hello' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().endsWith('O\x1b]0;hello'))
  })
  stream.push({ type: 'state', info: { ...info, title: 'Osc title' }, writable: true })
  stream.push({ type: 'output', sequence: 5, data: '\x07TAIL' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('O\x1b]0;hello\x07TAIL'))
  })
  await vi.waitFor(() => {
    assert.equal(statusBars(fixture).length, 4)
  })
  assert.ok(fixture.stdout.text().includes('O\x1b]0;hello\x07TAIL\x1b7'))
  assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Osc title · agent (watching)'))

  stream.push({ type: 'output', sequence: 6, data: 'P\x1b]0;hi\x1b' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().endsWith('P\x1b]0;hi\x1b'))
  })
  stream.push({ type: 'state', info: { ...info, title: 'Osc ST' }, writable: true })
  stream.push({ type: 'output', sequence: 7, data: '\\Q' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('P\x1b]0;hi\x1b\\Q'))
  })
  await vi.waitFor(() => {
    assert.equal(statusBars(fixture).length, 5)
  })
  assert.ok(fixture.stdout.text().includes('P\x1b]0;hi\x1b\\Q\x1b7'))
  assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Osc ST · agent (watching)'))

  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
})

test('control strings abort on CAN, SUB or a new escape without stranding the bar', async () => {
  const fixture = await started()
  const stream = fixture.getStream()!
  const info = terminalInfo()
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info, writable: true })
  await waitForScreen(fixture, 'READY')
  let bars = 2
  let outputSequence = 2

  for (const [bytes, title] of [
    ['X\x1b]0;x\x18', 'Osc CAN'],
    ['Y\x1b]0;y\x1a', 'Osc SUB'],
    ['D\x1bPq#0\x18', 'Dcs CAN'],
    ['E\x1bPfoo\x1a', 'Dcs SUB'],
    ['A\x1b_Gdata\x18', 'Apc CAN'],
    ['F\x1b_bar\x1a', 'Apc SUB'],
  ] as const) {
    stream.push({ type: 'output', sequence: outputSequence++, data: bytes })
    await vi.waitFor(() => {
      assert.ok(fixture.stdout.text().endsWith(bytes))
    })
    assert.equal(statusBars(fixture).length, bars)
    stream.push({ type: 'state', info: { ...info, title }, writable: true })
    await vi.waitFor(() => {
      assert.equal(statusBars(fixture).length, bars + 1)
    })
    assert.ok(statusBars(fixture).at(-1)!.includes(`DSH Terminal · ${title} · agent (watching)`))
    assert.ok(fixture.stdout.text().includes(`${bytes}\x1b7`))
    bars += 1
  }

  for (const payload of ['O\x1b]0;x', 'D\x1bPq', 'A\x1b_Gdata'] as const) {
    const first = `${payload}\x1b[`
    stream.push({ type: 'output', sequence: outputSequence++, data: first })
    await vi.waitFor(() => {
      assert.ok(fixture.stdout.text().endsWith(first))
    })
    assert.equal(statusBars(fixture).length, bars)
    stream.push({ type: 'output', sequence: outputSequence++, data: '2JZ' })
    await vi.waitFor(() => {
      assert.ok(fixture.stdout.text().includes(`${first}2JZ`))
    })
    await vi.waitFor(() => {
      assert.equal(statusBars(fixture).length, bars + 1)
    })
    assert.ok(fixture.stdout.text().includes(`${first}2JZ\x1b7`))
    bars += 1
  }

  stream.push({ type: 'output', sequence: outputSequence++, data: 'H\x1bPqopen' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().endsWith('H\x1bPqopen'))
  })
  assert.equal(statusBars(fixture).length, bars)
  stream.push({ type: 'state', info: { ...info, title: 'Dcs pending' }, writable: true })
  stream.push({ type: 'output', sequence: outputSequence++, data: '\x1b\\TAIL' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('H\x1bPqopen\x1b\\TAIL'))
  })
  await vi.waitFor(() => {
    assert.equal(statusBars(fixture).length, bars + 1)
  })
  assert.ok(fixture.stdout.text().includes('H\x1bPqopen\x1b\\TAIL\x1b7'))
  assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Dcs pending · agent (watching)'))

  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
})

test('snapshot renders, output passes through and a clamped resize is sent for a size mismatch', async () => {
  const fixture = await started({ columns: 200, rows: 60, env: { maxCols: 120, maxRows: 40 } })
  const stream = fixture.getStream()!
  const info = terminalInfo({ cols: 80, rows: 24, title: 'Build' })
  stream.push({ type: 'snapshot', sequence: 1, screen: 'SNAPSHOT', info, writable: true })
  await waitForScreen(fixture, 'SNAPSHOT')
  await vi.waitFor(() => {
    assert.equal(stream.sent.length, 1, 'the size mismatch should send one resize frame')
  })
  assert.deepEqual(stream.sent[0], { type: 'resize', sequence: 1, cols: 120, rows: 40 })
  const output = fixture.stdout.text()
  assert.ok(output.startsWith('\x1b[?1049h\x1b[2J\x1b[H'))
  assert.ok(output.includes(`DSH Terminal: Build (${TERMINAL_ATTACH_DETACH_CHORD_LABEL} to detach)`))

  stream.push({ type: 'output', sequence: 2, data: 'REMOTE-OUTPUT' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('REMOTE-OUTPUT'))
  })
  stream.push({
    type: 'state',
    info: { ...info, state: 'exited', exitCode: 0 },
    writable: false,
  })
  const result = await fixture.result
  assert.equal(result.reason, 'exited')
  assert.ok(stream.disposeCalls >= 1, 'the terminal exit disposes the attachment stream')
  assertTerminalRestored(fixture)
})

test('Ctrl+] d and Ctrl+] Ctrl+] detach locally, forwarding only bytes before a merged prefix', async () => {
  for (const [chunk, expected] of [['\x1dd', []], ['\x1d\x1d', []], ['abc\x1dddef', ['abc']], ['abc\x1d\x1ddef', ['abc']]] as const) {
    const fixture = await started()
    const stream = fixture.getStream()!
    stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info: terminalInfo(), writable: true })
    await waitForScreen(fixture, 'READY')
    fixture.stdin.emitData(chunk)
    const result = await fixture.result
    assert.equal(result.reason, 'detached')
    const writes = stream.sent.filter((item): item is Extract<TerminalInput, { type: 'write' }> => item.type === 'write')
    assert.deepEqual(writes.map(write => write.data), [...expected],
      'only bytes before the prefix reach the Host; the command and trailing bytes never forward')
    assert.equal(fixture.closeCalls(), 0, 'detaching never closes the Host terminal process')
    assertTerminalRestored(fixture)
  }
})

test('Ctrl+] prefix detaches across split chunks for both d and a second Ctrl+]', async () => {
  for (const second of ['d', '\x1d'] as const) {
    const { fixture, stream } = await startWithInfo({}, terminalInfo({ origin: 'agent', control: 'user' }))
    fixture.stdin.emitData('\x1d')
    await vi.waitFor(() => {
      const bar = statusBars(fixture).at(-1)!
      assert.ok(bar.includes('h hand back') && bar.includes('detach · Esc'), `prefix bar:\n${bar}`)
    })
    assert.equal(fixture.stdin.rawMode, true, 'the prefix byte does not detach by itself')
    fixture.stdin.emitData(second)
    assert.equal((await fixture.result).reason, 'detached')
    assert.equal(stream.sent.filter(item => item.type === 'write').length, 0)
    assertTerminalRestored(fixture)
  }
})

test('an input overflow while flushing bytes before a merged prefix stops without painting a prefix bar', async () => {
  const fixture = await started({ env: { maxInputBytes: 2 } })
  const stream = fixture.getStream()!
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info: terminalInfo(), writable: true })
  await waitForScreen(fixture, 'READY')
  const barsBefore = statusBars(fixture).length
  fixture.stdin.emitData('abc\x1dd')
  const result = await fixture.result
  assert.equal(result.reason, 'input-overflow')
  assert.equal(statusBars(fixture).length, barsBefore,
    'no prefix status bar is painted after the overflow has already stopped the attach')
  assert.equal(fixture.closeCalls(), 0)
  assertTerminalRestored(fixture)
})

test('Ctrl+] Esc and unknown prefix keys cancel without leaking bytes to the PTY', async () => {
  for (const cancel of ['\x1b', 'x'] as const) {
    const { fixture, stream } = await startWithInfo({}, terminalInfo({ origin: 'agent', control: 'user' }))
    fixture.stdin.emitData('\x1d')
    await vi.waitFor(() => assert.ok(statusBars(fixture).at(-1)!.includes('detach · Esc')))
    fixture.stdin.emitData(cancel)
    await vi.waitFor(() => {
      const bar = statusBars(fixture).at(-1)!
      assert.ok(bar.includes(`${TERMINAL_ATTACH_HAND_BACK_CHORD_LABEL} hand back · d detach`), `normal bar:\n${bar}`)
    })
    assert.equal(stream.sent.filter(item => item.type === 'write').length, 0, 'the cancel key is never forwarded')
    fixture.stdin.emitData('q')
    await vi.waitFor(() => {
      const writes = stream.sent.filter((item): item is Extract<TerminalInput, { type: 'write' }> => item.type === 'write')
      assert.deepEqual(writes.map(write => write.data), ['q'], 'ordinary input resumes after the prefix cancels')
    })
    fixture.stdin.emitData('\x1dd')
    assert.equal((await fixture.result).reason, 'detached')
  }
})

test('Ctrl+] h hands back with confirmation false, stays attached and watches after the authoritative state', async () => {
  const info = terminalInfo({ origin: 'agent', control: 'user' })
  const { fixture, stream } = await startWithInfo({}, info)
  const calls: Array<{ readonly confirmed: boolean; readonly signal: AbortSignal | undefined }> = []
  fixture.port.handBack = async (_sessionId, _id, confirmed, signal) => {
    calls.push({ confirmed, signal })
    return 'returned'
  }
  fixture.stdin.emitData('\x1dh')
  await vi.waitFor(() => assert.equal(calls.length, 1))
  assert.equal(calls[0]!.confirmed, false)
  assert.ok(calls[0]!.signal !== undefined && !calls[0]!.signal.aborted)
  await vi.waitFor(() => {
    assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Build · Returned to Agent'),
      `returned notice:\n${statusBars(fixture).at(-1)}`)
  })
  assert.equal(fixture.stdin.rawMode, true, 'a successful hand-back leaves the terminal attached')
  stream.push({ type: 'state', info: { ...info, control: 'agent' }, writable: true })
  await vi.waitFor(() => {
    assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Build · agent (watching)'),
      `watching state replaces the transient notice:\n${statusBars(fixture).at(-1)}`)
  })
  stream.push({ type: 'output', sequence: 2, data: 'AFTER-HANDBACK' })
  await vi.waitFor(() => assert.ok(fixture.stdout.text().includes('AFTER-HANDBACK')))
  assert.equal(fixture.stdin.rawMode, true)
  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
  assertTerminalRestored(fixture)
})

test('a returned outcome never covers an authoritative watching state that arrived first', async () => {
  const info = terminalInfo({ origin: 'agent', control: 'user' })
  const { fixture, stream } = await startWithInfo({}, info)
  let resolveHandBack!: (outcome: 'returned') => void
  fixture.port.handBack = () => new Promise<'returned'>((resolve) => { resolveHandBack = resolve })
  fixture.stdin.emitData('\x1dh')
  await vi.waitFor(() => assert.ok(statusBars(fixture).at(-1)!.includes('Handing back…')))
  stream.push({ type: 'state', info: { ...info, control: 'agent' }, writable: true })
  await vi.waitFor(() => {
    assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Build · agent (watching)'),
      `the authoritative state arrives first:\n${statusBars(fixture).at(-1)}`)
  })
  resolveHandBack('returned')
  await vi.waitFor(() => {
    const bar = statusBars(fixture).at(-1)!
    assert.equal(bar.includes('Handing back…'), false,
      'the race predicate only becomes true after the RPC settles')
    assert.equal(bar.includes('Returned to Agent'), false,
      'the earlier watching state is not covered by a transient notice')
    assert.ok(bar.includes('DSH Terminal · Build · agent (watching)'))
  })
  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
  assertTerminalRestored(fixture)
})

test('needs-confirmation keeps keys off the PTY, cancels with n/Esc, preserves confirm through prefix Esc and confirms with y', async () => {
  const info = terminalInfo({ origin: 'agent', control: 'user' })
  const { fixture, stream } = await startWithInfo({}, info)
  const calls: boolean[] = []
  fixture.port.handBack = async (_sessionId, _id, confirmed) => {
    calls.push(confirmed)
    return confirmed ? 'returned' : 'needs-confirmation'
  }
  fixture.stdin.emitData('\x1dh')
  await vi.waitFor(() => assert.deepEqual(calls, [false]))
  await vi.waitFor(() => {
    assert.ok(statusBars(fixture).at(-1)!.includes('Hand back to Agent? y confirm · n/Esc cancel'),
      `confirmation prompt:\n${statusBars(fixture).at(-1)}`)
  })
  fixture.stdin.emitData('abc')
  assert.equal(stream.sent.filter(item => item.type === 'write').length, 0, 'ordinary keys never leak during confirmation')
  fixture.stdin.emitData('n')
  await vi.waitFor(() => {
    const bar = statusBars(fixture).at(-1)!
    assert.ok(bar.includes(`${TERMINAL_ATTACH_HAND_BACK_CHORD_LABEL} hand back · d detach`), `normal bar:\n${bar}`)
  })
  assert.deepEqual(calls, [false])

  fixture.stdin.emitData('\x1dh')
  await vi.waitFor(() => assert.deepEqual(calls, [false, false]))
  await vi.waitFor(() => assert.ok(statusBars(fixture).at(-1)!.includes('Hand back to Agent?')))
  fixture.stdin.emitData('\x1d')
  await vi.waitFor(() => assert.ok(statusBars(fixture).at(-1)!.includes('h hand back') && statusBars(fixture).at(-1)!.includes('Esc')))
  fixture.stdin.emitData('\x1b')
  await vi.waitFor(() => {
    assert.ok(statusBars(fixture).at(-1)!.includes('Hand back to Agent? y confirm · n/Esc cancel'),
      'Esc from the prefix returns to the confirmation instead of normal mode')
  })
  assert.deepEqual(calls, [false, false], 'prefix cancel never starts another RPC')
  fixture.stdin.emitData('y')
  await vi.waitFor(() => assert.deepEqual(calls, [false, false, true]))
  await vi.waitFor(() => assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Build · Returned to Agent')))
  assert.equal(stream.sent.filter(item => item.type === 'write').length, 0)
  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
  assertTerminalRestored(fixture)
})

test('Host state invalidates an open confirmation and Ctrl+] d still detaches during confirmation', async () => {
  {
    const info = terminalInfo({ origin: 'agent', control: 'user' })
    const { fixture } = await startWithInfo({}, info)
    fixture.port.handBack = async () => 'needs-confirmation'
    fixture.stdin.emitData('\x1dh')
    await vi.waitFor(() => assert.ok(statusBars(fixture).at(-1)!.includes('Hand back to Agent?')))
    fixture.stdin.emitData('\x1dd')
    assert.equal((await fixture.result).reason, 'detached')
    assertTerminalRestored(fixture)
  }
  {
    const info = terminalInfo({ origin: 'agent', control: 'user' })
    const { fixture, stream } = await startWithInfo({}, info)
    let calls = 0
    fixture.port.handBack = async () => { calls += 1; return 'needs-confirmation' }
    fixture.stdin.emitData('\x1dh')
    await vi.waitFor(() => assert.ok(statusBars(fixture).at(-1)!.includes('Hand back to Agent?')))
    stream.push({ type: 'state', info: { ...info, control: 'agent' }, writable: true })
    await vi.waitFor(() => {
      const bar = statusBars(fixture).at(-1)!
      assert.ok(bar.includes('DSH Terminal · Build · agent (watching)'))
      assert.equal(bar.includes('Hand back to Agent?'), false)
    })
    assert.equal(calls, 1)
    fixture.stdin.emitData('y')
    await vi.waitFor(() => {
      const writes = stream.sent.filter((item): item is Extract<TerminalInput, { type: 'write' }> => item.type === 'write')
      assert.deepEqual(writes.map(write => write.data), ['y'], 'once the state invalidates confirmation, keys are ordinary input again')
    })
    assert.equal(calls, 1)
    fixture.stdin.emitData('\x1dd')
    assert.equal((await fixture.result).reason, 'detached')
    assertTerminalRestored(fixture)
  }
})

test('handback-inflight ignores duplicate requests, survives prefix cancel, and detaches abort the RPC', async () => {
  const info = terminalInfo({ origin: 'agent', control: 'user' })
  const { fixture, stream } = await startWithInfo({}, info)
  let calls = 0
  let capturedSignal: AbortSignal | undefined
  let resolveHandBack!: (outcome: 'returned') => void
  fixture.port.handBack = (_sessionId, _id, _confirmed, signal) => {
    calls += 1
    capturedSignal = signal
    return new Promise<'returned'>((resolve) => { resolveHandBack = resolve })
  }
  fixture.stdin.emitData('\x1dh')
  await vi.waitFor(() => assert.equal(calls, 1))
  await vi.waitFor(() => {
    assert.ok(statusBars(fixture).at(-1)!.includes(`Handing back… · ${TERMINAL_ATTACH_DETACH_CHORD_LABEL} detach`),
      `in-flight bar:\n${statusBars(fixture).at(-1)}`)
  })
  assert.ok(capturedSignal !== undefined && !capturedSignal.aborted)
  fixture.stdin.emitData('\x1d')
  await vi.waitFor(() => {
    const bar = statusBars(fixture).at(-1)!
    assert.ok(bar.includes('detach · Esc'), `prefix bar during in-flight:\n${bar}`)
    assert.equal(bar.includes('h hand back'), false, 'in-flight prefix does not advertise the ignored hand-back command')
  })
  fixture.stdin.emitData('\x1b')
  await vi.waitFor(() => assert.ok(statusBars(fixture).at(-1)!.includes('Handing back…')))
  assert.equal(calls, 1)
  fixture.stdin.emitData('\x1dh')
  await vi.waitFor(() => assert.ok(statusBars(fixture).at(-1)!.includes('Handing back…')))
  assert.equal(calls, 1, 'a duplicate Ctrl+] h never starts a concurrent RPC')
  fixture.stdin.emitData('\x1dd')
  const result = await fixture.result
  assert.equal(result.reason, 'detached')
  assert.equal(capturedSignal?.aborted, true, 'detaching aborts the in-flight hand-back signal')
  assertTerminalRestored(fixture)
  const writesAfterRestore = fixture.stdout.writes.length
  resolveHandBack('returned')
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(fixture.stdout.writes.length, writesAfterRestore, 'a late settlement never writes after detach')
  assert.equal(stream.sent.filter(item => item.type === 'write').length, 0)
})

test('an in-flight hand-back settling in prefix mode restores the h hand back hint', async () => {
  for (const outcome of ['needs-confirmation', 'unavailable'] as const) {
    const info = terminalInfo({ origin: 'agent', control: 'user' })
    const { fixture } = await startWithInfo({}, info)
    let resolveHandBack!: (value: typeof outcome) => void
    fixture.port.handBack = () => new Promise<typeof outcome>((resolve) => { resolveHandBack = resolve })
    fixture.stdin.emitData('\x1dh')
    await vi.waitFor(() => assert.ok(statusBars(fixture).at(-1)!.includes('Handing back…')))
    fixture.stdin.emitData('\x1d')
    await vi.waitFor(() => {
      const bar = statusBars(fixture).at(-1)!
      assert.ok(bar.includes('detach · Esc'), `prefix bar during in-flight:\n${bar}`)
      assert.equal(bar.includes('h hand back'), false, 'in-flight prefix hides the ignored hand-back command')
    })
    resolveHandBack(outcome)
    await vi.waitFor(() => {
      const bar = statusBars(fixture).at(-1)!
      assert.ok(bar.includes('h hand back'), `settled prefix bar restores hand back:\n${bar}`)
    })
    fixture.stdin.emitData('\x1b')
    fixture.stdin.emitData('\x1dd')
    assert.equal((await fixture.result).reason, 'detached')
    assertTerminalRestored(fixture)
  }
})

test('unavailable and rejected hand-back outcomes show a notice and keep the attach alive', async () => {
  {
    const { fixture } = await startWithInfo(
      { columns: 140, rows: 24 },
      terminalInfo({ origin: 'agent', control: 'user', cols: 120 }),
    )
    fixture.port.handBack = async () => 'unavailable'
    fixture.stdin.emitData('\x1dh')
    await vi.waitFor(() => {
      assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Build · Cannot hand back right now'),
        `unavailable notice:\n${statusBars(fixture).at(-1)}`)
    })
    assert.equal(fixture.stdin.rawMode, true)
    fixture.stdin.emitData('\x1dd')
    assert.equal((await fixture.result).reason, 'detached')
    assertTerminalRestored(fixture)
  }
  {
    const { fixture } = await startWithInfo(
      { columns: 140, rows: 24 },
      terminalInfo({ origin: 'agent', control: 'user', cols: 120 }),
    )
    fixture.port.handBack = async () => { throw new Error('boom') }
    fixture.stdin.emitData('\x1dh')
    await vi.waitFor(() => {
      assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Build · Hand back failed: boom'),
        `failure notice:\n${statusBars(fixture).at(-1)}`)
    })
    assert.equal(fixture.stdin.rawMode, true)
    fixture.stdin.emitData('\x1dd')
    assert.equal((await fixture.result).reason, 'detached')
    assertTerminalRestored(fixture)
  }
})

test('Ctrl+] h on a non-agent or already-handed-back terminal reports unavailable without an RPC', async () => {
  for (const info of [terminalInfo({ origin: 'agent', control: 'agent' }), terminalInfo({ origin: 'user', control: 'user' })]) {
    const { fixture } = await startWithInfo({}, info)
    let calls = 0
    fixture.port.handBack = async () => { calls += 1; return 'returned' }
    fixture.stdin.emitData('\x1dh')
    await vi.waitFor(() => {
      assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Build · Hand back unavailable'),
        `unavailable notice:\n${statusBars(fixture).at(-1)}`)
    })
    assert.equal(calls, 0)
    fixture.stdin.emitData('\x1dd')
    assert.equal((await fixture.result).reason, 'detached')
    assertTerminalRestored(fixture)
  }
})

test('short terminals without a status bar run hand-back confirmation without leaking status escapes', async () => {
  const info = terminalInfo({ origin: 'agent', control: 'user', rows: 3 })
  const { fixture, stream } = await startWithInfo({ columns: 80, rows: 3 }, info)
  const calls: boolean[] = []
  let resolveFirst!: (outcome: 'needs-confirmation') => void
  fixture.port.handBack = async (_sessionId, _id, confirmed) => {
    calls.push(confirmed)
    if (!confirmed) return new Promise<'needs-confirmation'>((resolve) => { resolveFirst = resolve })
    return 'returned'
  }
  fixture.stdin.emitData('\x1dh')
  await vi.waitFor(() => assert.deepEqual(calls, [false]))
  assert.equal(fixture.stdout.text().includes('\x1b[0;7m'), false, 'no status bar is painted')
  resolveFirst('needs-confirmation')
  await Promise.resolve()
  await Promise.resolve()
  fixture.stdin.emitData('abc')
  assert.equal(stream.sent.filter(item => item.type === 'write').length, 0)
  assert.equal(fixture.stdout.text().includes('\x1b[0;7m'), false)
  fixture.stdin.emitData('y')
  await vi.waitFor(() => assert.deepEqual(calls, [false, true]))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(fixture.stdin.rawMode, true)
  assert.equal(fixture.stdout.text().includes('Returned to Agent'), false, 'no status bar exists to paint the notice')
  assert.equal(fixture.stdout.text().includes('\x1b[0;7m'), false, 'inline notices never leak a status bar escape')
  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
  assertTerminalRestored(fixture)
})

test('detach clears the transient notice timer so no delayed status bar write escapes after exit', async () => {
  const { fixture } = await startWithInfo({}, terminalInfo({ origin: 'agent', control: 'agent' }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    fixture.stdin.emitData('\x1dh')
    assert.ok(statusBars(fixture).at(-1)!.includes('DSH Terminal · Build · Hand back unavailable'))
    assert.equal(vi.getTimerCount(), 1)
    fixture.stdin.emitData('\x1dd')
    assert.equal((await fixture.result).reason, 'detached')
    assert.equal(vi.getTimerCount(), 0, 'detach clears the pending notice timer')
    const writesAfterRestore = fixture.stdout.writes.length
    vi.advanceTimersByTime(5000)
    await Promise.resolve()
    assert.equal(fixture.stdout.writes.length, writesAfterRestore)
  } finally {
    vi.useRealTimers()
  }
})

test('multi-byte UTF-8 split across Buffer chunks reaches the Host intact', async () => {
  const fixture = await started()
  const stream = fixture.getStream()!
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info: terminalInfo(), writable: true })
  await waitForScreen(fixture, 'READY')
  const bytes = Buffer.from('你', 'utf8')
  assert.equal(bytes.length, 3)
  fixture.stdin.emitData(bytes.subarray(0, 1))
  fixture.stdin.emitData(bytes.subarray(1, 2))
  assert.equal(stream.sent.filter(item => item.type === 'write').length, 0,
    'incomplete UTF-8 bytes are buffered, not forwarded as replacement output')
  fixture.stdin.emitData(bytes.subarray(2, 3))
  await vi.waitFor(() => {
    assert.equal(stream.sent.filter(item => item.type === 'write').length, 1)
  })
  const write = stream.sent.find((item): item is Extract<TerminalInput, { type: 'write' }> => item.type === 'write')!
  assert.equal(write.data, '你')
  assert.equal(write.typed, true)
  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
})

test('terminal protocol replies send typed=false across split and coalesced chunks while ordinary input sends typed=true', async () => {
  const replies = [
    '\x1b[12;34R',
    '\x1b[?12;34R',
    '\x1b[?1;2c',
    '\x1b[>0;276;0c',
    '\x1b[0n',
    '\x1b[3n',
    '\x1b[?0u',
    '\x1b[?997;2n',
    '\x1b[?2004;2$y',
    '\x1b[6;20;10t',
    '\x1b[4;20;10t',
    '\x1b[8;24;80t',
    '\x1b[I',
    '\x1b[O',
    '\x1b]10;rgb:ffff/ffff/ffff\x07',
    '\x1b]11;rgb:0000/0000/0000\x1b\\',
  ]
  for (const reply of replies) assert.equal(isTerminalProtocolReply(reply), true, reply)
  assert.equal(isTerminalProtocolReply('\x1b[12;34R\x1b[?1;2c\x1b[I'), true,
    'coalesced replies are all protocol replies')
  for (const input of [
    'a',
    '\x1b[12;34R x',
    'abc\x1b[12;34R',
    '\x1b[12;',
    '\x1b[',
    '\x1b',
    '\x1b]11;rgb:ffff/ffff/ffff',
  ]) {
    assert.equal(isTerminalProtocolReply(input), false, input)
  }

  const fixture = await started()
  const stream = fixture.getStream()!
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info: terminalInfo(), writable: true })
  await waitForScreen(fixture, 'READY')

  fixture.stdin.emitData('\x1b[12;')
  assert.equal(stream.sent.filter(item => item.type === 'write').length, 0,
    'an incomplete protocol reply waits for the rest of its bytes')
  fixture.stdin.emitData('34R')
  await vi.waitFor(() => {
    assert.equal(stream.sent.filter(item => item.type === 'write').length, 1)
  })
  fixture.stdin.emitData('\x1b[?1;2c\x1b[I')
  await vi.waitFor(() => {
    assert.equal(stream.sent.filter(item => item.type === 'write').length, 2)
  })
  fixture.stdin.emitData('\x1b]11;rgb:ffff/')
  fixture.stdin.emitData('ffff/ffff\x07')
  await vi.waitFor(() => {
    assert.equal(stream.sent.filter(item => item.type === 'write').length, 3)
  })
  fixture.stdin.emitData('\x1b[6;20;10t\x1b[?12;34R')
  await vi.waitFor(() => {
    assert.equal(stream.sent.filter(item => item.type === 'write').length, 4)
  })
  const replyWrites = stream.sent.filter((item): item is Extract<TerminalInput, { type: 'write' }> => item.type === 'write')
  assert.deepEqual(replyWrites.map(write => write.data), [
    '\x1b[12;34R',
    '\x1b[?1;2c\x1b[I',
    '\x1b]11;rgb:ffff/ffff/ffff\x07',
    '\x1b[6;20;10t\x1b[?12;34R',
  ])
  for (const write of replyWrites) assert.equal(write.typed, undefined, 'protocol replies must not claim user takeover')
  assert.deepEqual(replyWrites.map(write => write.sequence), [1, 2, 3, 4])

  fixture.stdin.emitData('\x1b[1;1Rz')
  await vi.waitFor(() => {
    assert.equal(stream.sent.length, 6)
  })
  assert.deepEqual(stream.sent[4], { type: 'write', sequence: 5, data: '\x1b[1;1R' })
  assert.deepEqual(stream.sent[5], { type: 'write', sequence: 6, data: 'z', typed: true },
    'the user byte coalesced with a reply still marks its own frame typed')
  fixture.stdin.emitData('\x1b')
  await vi.waitFor(() => {
    assert.equal(stream.sent.length, 7)
  })
  assert.deepEqual(stream.sent[6], { type: 'write', sequence: 7, data: '\x1b', typed: true },
    'a lone Escape key is ordinary user input, never buffered as a reply prefix')
  fixture.stdin.emitData('\x1dd')
  assert.equal((await fixture.result).reason, 'detached')
})

test('inputWindow queues input until an acknowledgement releases it', async () => {
  const overhead = 10
  const first = { type: 'write' as const, sequence: 1, data: 'a', typed: true as const }
  const second = { type: 'write' as const, sequence: 2, data: 'b', typed: true as const }
  const frameBytes = (command: unknown): number => Buffer.byteLength(JSON.stringify(command), 'utf8') + overhead
  const maxBytes = frameBytes(first) + 5
  const fixture = await started({ env: { maxInputBytes: 4096, maxBufferedBytes: 8192 } })
  const stream = fixture.getStream()!
  const info = terminalInfo()
  stream.push({
    type: 'snapshot',
    sequence: 1,
    screen: 'READY',
    info,
    writable: true,
    inputWindow: { maxBytes, frameOverheadBytes: overhead },
  })
  await waitForScreen(fixture, 'READY')

  fixture.stdin.emitData('a')
  fixture.stdin.emitData('b')
  assert.equal(stream.sent.length, 1, 'the second frame waits for window capacity')
  assert.deepEqual(stream.sent[0], first)

  stream.push({ type: 'ack', sequence: 1 })
  stream.push({ type: 'output', sequence: 2, data: 'ACK-MARKER' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('ACK-MARKER'))
  })
  assert.equal(stream.sent.length, 2, 'the acknowledgement releases the queued frame')
  assert.deepEqual(stream.sent[1], second)

  stream.push({ type: 'ack', sequence: 2, refusal: 'read-only' })
  stream.push({ type: 'output', sequence: 3, data: 'REFUSAL-MARKER' })
  await vi.waitFor(() => {
    assert.ok(fixture.stdout.text().includes('REFUSAL-MARKER'))
  })
  fixture.stdin.emitData('c')
  assert.equal(stream.sent.length, 2, 'a refused acknowledgement keeps the stream read-only')
  stream.push({ type: 'state', info: { ...info, state: 'exited', exitCode: 0 }, writable: false })
  assert.equal((await fixture.result).reason, 'exited')
})

test('an input overflow aborts the attach as input-overflow and restores the terminal', async () => {
  const fixture = await started({ env: { maxInputBytes: 2 } })
  const stream = fixture.getStream()!
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info: terminalInfo(), writable: true })
  await waitForScreen(fixture, 'READY')
  fixture.stdin.emitData('abc')
  const result = await fixture.result
  assert.equal(result.reason, 'input-overflow')
  assert.equal(stream.sent.filter(item => item.type === 'write').length, 0)
  assertTerminalRestored(fixture)
})

test('remote exit restores the terminal unconditionally', async () => {
  const fixture = await started()
  const stream = fixture.getStream()!
  const info = terminalInfo()
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info, writable: true })
  await waitForScreen(fixture, 'READY')
  assert.equal(fixture.stdin.rawMode, true)
  stream.push({ type: 'state', info: { ...info, state: 'exited', exitCode: 7 }, writable: false })
  const result = await fixture.result
  assert.equal(result.reason, 'exited')
  assert.equal(result.reason === 'exited' ? result.info?.exitCode : undefined, 7)
  assert.ok(stream.disposeCalls >= 1, 'the Host exited state ends the attach without another Ctrl+]')
  assertTerminalRestored(fixture)
})

test('a failed Host terminal state exits the attachment with its error and restores the terminal', async () => {
  const fixture = await started()
  const stream = fixture.getStream()!
  const info = terminalInfo()
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info, writable: true })
  await waitForScreen(fixture, 'READY')
  stream.push({
    type: 'state',
    info: { ...info, state: 'failed', error: 'pty failed' },
    writable: false,
  })
  const result = await fixture.result
  assert.equal(result.reason, 'exited')
  assert.equal(result.reason === 'exited' ? result.info?.state : undefined, 'failed')
  assert.equal(result.reason === 'exited' ? result.error : undefined, 'pty failed')
  assertTerminalRestored(fixture)
})

test('a carrier failure restores the terminal unconditionally', async () => {
  const fixture = await started()
  const stream = fixture.getStream()!
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info: terminalInfo(), writable: true })
  await waitForScreen(fixture, 'READY')
  stream.fail(new Error('carrier lost'))
  const result = await fixture.result
  assert.equal(result.reason, 'carrier-lost')
  assert.match(result.reason === 'carrier-lost' ? result.error ?? '' : '', /carrier lost/u)
  assertTerminalRestored(fixture)
})

test('non-TTY streams are refused before any escape sequence or raw-mode change', async () => {
  const fixture = createFixture({ stdinTTY: false })
  const result: TerminalAttachResult = await fixture.result
  assert.deepEqual(result, { reason: 'not-tty' })
  assert.equal(fixture.stdout.writes.length, 0)
  assert.deepEqual(fixture.stdin.setRawCalls, [])
  assert.equal(fixture.attachCalls(), 0)
  assert.equal(fixture.stdin.resumed, 0)

  const outFixture = createFixture({ stdoutTTY: false })
  assert.deepEqual(await outFixture.result, { reason: 'not-tty' })
  assert.equal(outFixture.stdout.writes.length, 0)
  assert.equal(outFixture.attachCalls(), 0)
})

test('an external AbortSignal detaches and restores the terminal without closing the Host terminal', async () => {
  const controller = new AbortController()
  const fixture = await started({ signal: controller.signal })
  const stream = fixture.getStream()!
  stream.push({ type: 'snapshot', sequence: 1, screen: 'READY', info: terminalInfo(), writable: true })
  await waitForScreen(fixture, 'READY')
  assert.equal(fixture.stdin.rawMode, true)
  controller.abort()
  const result = await fixture.result
  assert.equal(result.reason, 'detached')
  assert.ok(stream.disposeCalls >= 1, 'the remote stream handle is disposed')
  assert.equal(fixture.closeCalls(), 0, 'detaching never closes the Host PTY')
  assertTerminalRestored(fixture)
})

test('a pre-aborted signal detaches before entering the alt screen or raw mode', async () => {
  const controller = new AbortController()
  controller.abort()
  const fixture = createFixture({ signal: controller.signal })
  const result: TerminalAttachResult = await fixture.result
  assert.deepEqual(result, { reason: 'detached' })
  assert.equal(fixture.stdout.writes.length, 0)
  assert.deepEqual(fixture.stdin.setRawCalls, [])
  assert.equal(fixture.attachCalls(), 0)
  assert.equal(fixture.closeCalls(), 0)
})
