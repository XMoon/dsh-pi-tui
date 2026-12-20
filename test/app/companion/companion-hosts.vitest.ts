import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import type { WebTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { JobObservationPort, JobObservedSnapshot } from '../../../src/runtime/job-observation-port.ts'
import type { TerminalPort } from '../../../src/runtime/terminal-port.ts'
import type { TerminalAttachInput, TerminalAttachOutput } from '../../../src/tui/terminal/attach-session.ts'
import { JobInspectorPanel } from '../../../src/tui/panels/job-inspector-panel.ts'
import { runCompanionJobHost } from '../../../src/app/bootstrap/companion-job-host.ts'
import { runCompanionTerminalHost } from '../../../src/app/bootstrap/companion-terminal-host.ts'
import { VirtualTerminal } from '../../support/virtual-terminal.ts'

class EventSource {
  readonly listeners = new Map<string, Set<(...args: never[]) => void>>()
  on(event: string, listener: (...args: never[]) => void): this {
    let set = this.listeners.get(event)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
    return this
  }
  off(event: string, listener: (...args: never[]) => void): this {
    this.listeners.get(event)?.delete(listener)
    return this
  }
  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      ;(listener as (...args: unknown[]) => void)(...args)
    }
  }
  count(event?: string): number {
    if (event !== undefined) return this.listeners.get(event)?.size ?? 0
    let total = 0
    for (const set of this.listeners.values()) total += set.size
    return total
  }
}

class FakeStdin extends EventSource implements TerminalAttachInput {
  isTTY = true
  rawMode = false
  readonly setRawCalls: boolean[] = []
  resumed = 0
  paused = 0
  setRawMode(mode: boolean): void {
    this.rawMode = mode
    this.setRawCalls.push(mode)
  }
  resume(): void { this.resumed += 1 }
  pause(): void { this.paused += 1 }
}

class FakeStdout extends EventSource implements TerminalAttachOutput {
  isTTY = true
  columns = 80
  rows = 24
  readonly writes: string[] = []
  write(data: string): unknown {
    this.writes.push(data)
    return true
  }
  text(): string {
    return this.writes.join('')
  }
}

class JobStdin extends EventSource {
  isTTY = true
  paused = 0
  pause(): void { this.paused += 1 }
}

function snapshot(overrides: Partial<JobObservedSnapshot> = {}): JobObservedSnapshot {
  return {
    jobId: 'job-1',
    kind: 'bash',
    label: 'bash · build',
    status: 'running',
    text: 'retained output line\n',
    gapBefore: false,
    settled: false,
    ...overrides,
  }
}

function observationPort(state: { closed: number; stopped: number }): JobObservationPort {
  return {
    open(_sessionId, _jobId, listener) {
      listener(snapshot())
      return () => { state.closed += 1 }
    },
    async stop() {
      state.stopped += 1
      return { kind: 'requested' }
    },
  }
}

async function waitForJobText(vt: VirtualTerminal, text: string): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    await vt.waitForRender()
    if (vt.getViewport().join('\n').includes(text)) return
  }
  assert.fail(`expected ${JSON.stringify(text)} on the companion job screen:\n${vt.getViewport().join('\n')}`)
}

afterEach(() => {
  vi.restoreAllMocks()
})

test('terminal companion host merges stdin EOF into detach and restores the terminal without closing the Host PTY', async () => {
  const stdin = new FakeStdin()
  const stdout = new FakeStdout()
  let environmentSignalAborted = false
  let closeCalls = 0
  let attached = 0
  let started!: () => void
  const environmentStarted = new Promise<void>(resolve => { started = resolve })
  const port: TerminalPort = {
    environment: async (_sessionId, signal) => {
      started()
      return await new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          environmentSignalAborted = true
          reject(new Error('environment aborted'))
        }, { once: true })
      })
    },
    shells: async () => [],
    list: async () => [],
    create: async () => { throw new Error('unused') },
    watch: () => { throw new Error('unused') },
    attach: () => {
      attached += 1
      throw new Error('attach must not start after EOF')
    },
    handBack: async () => 'returned',
    close: async () => { closeCalls += 1 },
    dispose: () => {},
  }
  const pending = runCompanionTerminalHost({
    port,
    sessionId: 'session-1',
    terminalId: 'terminal-1' as WebTerminalId,
    stdin,
    stdout,
  })
  await environmentStarted
  stdin.emit('end')
  assert.equal(await pending, 0)
  assert.equal(environmentSignalAborted, true)
  assert.equal(attached, 0)
  assert.equal(closeCalls, 0, 'the companion terminal host never closes the Host PTY')
  assert.equal(stdin.rawMode, false)
  assert.deepEqual(stdin.setRawCalls, [true, false])
  assert.ok(stdout.text().includes('\x1b[?1049l'), 'the main screen is restored')
  assert.equal(stdin.count('end'), 0)
  assert.equal(stdin.count('close'), 0)
  assert.equal(stdin.count('data'), 0)
})

test('terminal companion host handles a pre-aborted signal before entering raw mode and rejects non-TTY with one stderr line', async () => {
  const controller = new AbortController()
  controller.abort()
  const stdin = new FakeStdin()
  const stdout = new FakeStdout()
  let environmentCalls = 0
  const port: TerminalPort = {
    environment: async () => {
      environmentCalls += 1
      throw new Error('unused')
    },
    shells: async () => [],
    list: async () => [],
    create: async () => { throw new Error('unused') },
    watch: () => { throw new Error('unused') },
    attach: () => { throw new Error('unused') },
    handBack: async () => 'returned',
    close: async () => {},
    dispose: () => {},
  }
  assert.equal(await runCompanionTerminalHost({
    port,
    sessionId: 'session-1',
    terminalId: 'terminal-1' as WebTerminalId,
    stdin,
    stdout,
    signal: controller.signal,
  }), 0)
  assert.equal(environmentCalls, 0)
  assert.deepEqual(stdin.setRawCalls, [])
  assert.equal(stdout.writes.length, 0)
  assert.equal(stdin.count(), 0)

  let stderr = ''
  const notTtyIn = new FakeStdin()
  notTtyIn.isTTY = false
  assert.equal(await runCompanionTerminalHost({
    port,
    sessionId: 'session-1',
    terminalId: 'terminal-1' as WebTerminalId,
    stdin: notTtyIn,
    stdout,
    stderr: { write: (text: string) => { stderr += text } },
  }), 1)
  assert.equal(stderr.split('\n').filter(Boolean).length, 1)
  assert.match(stderr, /^companion terminal failed: Attaching a terminal requires an interactive TTY\./u)
  assert.equal(notTtyIn.count(), 0)
})

test('companion job host paints the observed Job, disposes its panel/observer on Ctrl+C, and removes stdin/signal listeners', async () => {
  const vt = new VirtualTerminal(100, 30)
  const stdin = new JobStdin()
  const state = { closed: 0, stopped: 0 }
  const disposeSpy = vi.spyOn(JobInspectorPanel.prototype, 'dispose')
  const controller = new AbortController()
  const pending = runCompanionJobHost({
    sessionId: 'session-1',
    jobId: 'job-1',
    opening: { kind: 'bash', label: 'bash · build', status: 'running' },
    theme: 'dark',
    jobObservation: observationPort(state),
    signal: controller.signal,
    terminal: vt,
    isTTY: true,
    stdin,
  })
  await waitForJobText(vt, 'bash · build')
  assert.match(vt.getViewport().join('\n'), /retained output line/u)
  const stopBoundary = vt.writes.length
  vt.sendInput('\x03')
  assert.equal(await pending, 0)
  assert.equal(state.closed, 1)
  assert.equal(disposeSpy.mock.calls.length, 1)
  assert.equal(stdin.count(), 0, 'stdin end/close listeners are removed on exit')
  const stopOutput = vt.writes.slice(stopBoundary).join('')
  assert.ok(stopOutput.includes('\x1b[?1049l'), 'the alt screen exits')
  assert.equal(stopOutput.includes('Close [Esc]'), false, 'the stopped Job chrome is not replayed onto the main screen')
  assert.equal(stopOutput.includes('bash · build'), false, 'the stopped Job frame is not replayed onto the main screen')
})

test('companion job host exits on TTY EOF and signal abort with the same idempotent cleanup', async () => {
  for (const trigger of ['eof', 'abort', 'ctrl-c'] as const) {
    const vt = new VirtualTerminal(100, 30)
    const stdin = new JobStdin()
    const state = { closed: 0, stopped: 0 }
    const controller = new AbortController()
    const disposeSpy = vi.spyOn(JobInspectorPanel.prototype, 'dispose')
    const pending = runCompanionJobHost({
      sessionId: 'session-1',
      jobId: 'job-1',
      opening: { kind: 'bash', label: 'bash · build', status: 'running' },
      jobObservation: observationPort(state),
      signal: controller.signal,
      terminal: vt,
      isTTY: true,
      stdin,
    })
    const disposeCountBefore = disposeSpy.mock.calls.length
    await waitForJobText(vt, 'bash · build')
    if (trigger === 'eof') stdin.emit('end')
    else if (trigger === 'abort') controller.abort()
    else vt.sendInput('\x03')
    assert.equal(await pending, 0)
    assert.equal(state.closed, 1)
    assert.equal(disposeSpy.mock.calls.length - disposeCountBefore, 1)
    assert.equal(stdin.count(), 0)
  }
})

test('companion job host refuses a non-TTY with one stderr line and never opens the observation', async () => {
  const state = { closed: 0, stopped: 0 }
  let stderr = ''
  const opened = vi.fn()
  const port: JobObservationPort = {
    open: (...args) => { opened(...args); return observationPort(state).open(...args) },
    stop: async () => ({ kind: 'requested' }),
  }
  assert.equal(await runCompanionJobHost({
    sessionId: 'session-1',
    jobId: 'job-1',
    jobObservation: port,
    isTTY: false,
    stderr: { write: (text: string) => { stderr += text } },
  }), 1)
  assert.equal(stderr.split('\n').filter(Boolean).length, 1)
  assert.equal(stderr, 'companion job view requires an interactive TTY\n')
  assert.equal(opened.mock.calls.length, 0)
  assert.equal(state.closed, 0)
})

test('companion job host uses the observed Job label for Stop notices when the opening label is absent', async () => {
  const vt = new VirtualTerminal(100, 30)
  const stdin = new JobStdin()
  let stopCalls = 0
  const port: JobObservationPort = {
    open(_sessionId, _jobId, listener) {
      listener(snapshot({ label: 'bash · observed' }))
      return () => {}
    },
    async stop() {
      stopCalls += 1
      return { kind: 'requested' }
    },
  }
  const pending = runCompanionJobHost({
    sessionId: 'session-1',
    jobId: 'job-1',
    jobObservation: port,
    terminal: vt,
    isTTY: true,
    stdin,
  })
  await waitForJobText(vt, 'bash · observed')
  vt.sendInput('s')
  await waitForJobText(vt, 'stopping bash · observed')
  assert.equal(stopCalls, 1)
  vt.sendInput('\x03')
  assert.equal(await pending, 0)
})
