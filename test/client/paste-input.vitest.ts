import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { readClipboardText } from '../../src/client/clipboard/read.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

test('steer carries the EXPANDED paste content, never the marker text', async () => {
  const vt = new VirtualTerminal(80, 24)
  const steered: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onSteer: (text: string) => steered.push(text) })
  app.start()
  startedApps.add(app)
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.input.steer': 'ctrl+x' }))
  await vt.waitForRender()
  const pasted = Array.from({ length: 12 }, (_, i) => 'real line ' + (i + 1)).join('\n')
  vt.sendInput('\x1b[200~' + pasted + '\x1b[201~')
  await vt.waitForRender()
  assert.equal(app.getDraft(), pasted)
  vt.sendInput('\x18') // ctrl+x — steer
  await vt.waitForRender()
  assert.deepEqual(steered, [pasted])
  app.stop()
})

test('a partially applied terminal stop rolls back before another external editor round trip', async () => {
  const vt = new VirtualTerminal(80, 24)
  const seen: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => {}, onExit: () => {},
    openExternalEditor: async draft => { seen.push(draft); return 'edited' },
    runOwned: (_label, task) => { Promise.resolve(task()).catch(() => {}) },
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  app.setDraft('before')
  const stop = vt.stop.bind(vt)
  const failure = vi.spyOn(vt, 'stop').mockImplementationOnce(() => {
    stop()
    throw new Error('stop exploded mid-way')
  })
  try {
    await assert.rejects(app.launchExternalEditor(), /stop exploded/)
  } finally {
    failure.mockRestore()
  }
  assert.deepEqual(seen, [])
  vt.sendInput(' after')
  assert.equal(app.getDraft(), 'before after', 'the surface resumes immediately after failed suspend')
  await app.launchExternalEditor()
  assert.deepEqual(seen, ['before after'])
  vt.sendInput('!')
  assert.equal(app.getDraft(), 'edited!')
})

test('clipboard text returns the raw helper payload without dropping trailing newlines', async () => {
  for (const [platform, env, command, output] of [
    ['darwin', {}, 'pbpaste', 'kept\n'],
    ['linux', { WAYLAND_DISPLAY: 'wayland-0' }, 'wl-paste', 'kept\n'],
    ['win32', {}, 'powershell', '保留\r\n'],
    ['win32', {}, 'powershell', 'kept'],
    ['win32', {}, 'powershell', 'kept\n'],
    ['win32', {}, 'powershell', ''],
    ['linux', { WSL_DISTRO_NAME: 'Debian' }, 'powershell.exe', 'first\n第二行\r\n\r\n'],
  ] as const) {
    const calls: Array<[string, readonly string[]]> = []
    const result = await readClipboardText(async (command, args) => {
      calls.push([command, args])
      return { stdout: Buffer.from(output), stderr: Buffer.alloc(0), code: 0 }
    }, { platform, env, exists: () => true })
    assert.equal(result, output, `${command} must preserve every byte of the returned text`)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]![0], command)
    if (command.startsWith('powershell')) {
      // The helper must read a single raw string and bypass line-oriented
      // pipeline formatting. This is a scripted command boundary, not a
      // native Windows clipboard execution.
      const script = calls[0]![1].at(-1)!
      assert.match(script, /Get-Clipboard\s+-Raw\b/)
      assert.match(script, /OpenStandardOutput\(\)/)
    } else {
      assert.deepEqual(calls[0]![1], command === 'wl-paste' ? ['--no-newline'] : [])
    }
  }
})

test('a failed PowerShell clipboard read does not paste partial output', async () => {
  const result = await readClipboardText(async () => ({
    stdout: Buffer.from('partial\n'), stderr: Buffer.from('clipboard error'), code: 1,
  }), { platform: 'win32', env: {}, exists: () => true })
  assert.equal(result, undefined)
})

// Same platform-policy seam already used by fullscreen-widget-parity;
// this is injected SGR headless evidence, not Windows qualification.
async function rightClick(vt: VirtualTerminal): Promise<void> {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const term = process.env.TERM_PROGRAM
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  process.env.TERM_PROGRAM = 'test-terminal'
  try {
    vt.sendInput('\x1b[<2;10;10M')
    vt.sendInput('\x1b[<2;10;10m')
  } finally {
    Object.defineProperty(process, 'platform', platform)
    if (term === undefined) delete process.env.TERM_PROGRAM
    else process.env.TERM_PROGRAM = term
  }
}

for (const move of ['focus', 'screen', 'hold'] as const) {
  test('right-click paste rejects a pending write after ' + move + ' changes, then recovers', async () => {
    const vt = new VirtualTerminal(100, 24)
    const tasks: Promise<unknown>[] = []
    let resolve!: (value: string) => void
    let reads = 0
    const app = new TuiApp(vt, {
      onSubmit: () => {}, onExit: () => {},
      runOwned: (_label, task) => { tasks.push(Promise.resolve(task())) },
    }, { readClipboardText: () => {
      reads += 1
      return new Promise<string>(done => { resolve = done })
    } })
    app.start()
    startedApps.add(app)
    app.setFullscreen(true)
    await vt.waitForRender()
    app.setDraft('base')
    await rightClick(vt)
    assert.equal(reads, 1)
    assert.equal(tasks.length, 1)
    const inputs: string[] = []
    let lease: ReturnType<ReturnType<TuiApp['unstableSurfaceHandle']>['mountComponent']> | undefined
    try {
      if (move === 'focus') {
        lease = app.unstableSurfaceHandle().mountComponent({
          render: () => ['capturing overlay'],
          handleInput: data => { inputs.push(data) },
        })
        await vt.waitForRender()
        assert.equal(lease.focused, true)
      } else if (move === 'screen') {
        app.setFullscreen(false)
        await vt.waitForRender()
      } else {
        app.holdSubmission('paste-attempt')
      }
      resolve(' stale')
      await tasks[0]
      assert.equal(app.getDraft(), 'base')
      assert.deepEqual(inputs, [])
    } finally {
      resolve(' stale')
      await tasks[0]
      lease?.close()
      if (move === 'hold') app.settleSubmission('paste-attempt', 'not-accepted')
      if (move === 'screen') app.setFullscreen(true)
    }
    await vt.waitForRender()
    await rightClick(vt)
    assert.equal(reads, 2)
    assert.equal(tasks.length, 2)
    resolve(' fresh')
    await tasks[1]
    assert.equal(app.getDraft(), 'base fresh')
    assert.deepEqual(inputs, [])
  })
}
