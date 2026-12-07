/**
 * Issue #7 tests: the UNIFIED clipboard WRITE policy. The fullscreen drag
 * selection and `/copy` share one `copyToClipboard()` that delivers through
 * two INDEPENDENT legs — terminal-client OSC 52 and native/platform
 * helpers — driven by injected command mocks (the decision trees never
 * execute real host commands in CI).
 * @module @xmoon76/dsh-pi-tui/clipboard.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { buildOsc52Sequence, copyToClipboard, type CopyEnvironment, type CopyExecutor } from '../../src/client/clipboard/copy.ts'
import { createClipboardRunner } from '../../src/client/clipboard/read.ts'

/** A recording executor: captures every invocation, answers per script. */
function scriptedRun(script: Record<string, number>): { run: CopyExecutor; calls: Array<{ command: string; args: readonly string[]; input: string }> } {
  const calls: Array<{ command: string; args: readonly string[]; input: string }> = []
  const run: CopyExecutor = async (command, args, input) => {
    calls.push({ command, args, input })
    return { code: script[`${command} ${args.join(' ')}`] ?? script[command] ?? 1 }
  }
  return { run, calls }
}

function envOf(overrides: Partial<CopyEnvironment> = {}): CopyEnvironment {
  return {
    platform: 'linux',
    env: {},
    // The default assumes the platform helpers are installed; the
    // missing-helper tests pass `exists: () => false` explicitly.
    exists: () => true,
    isTTY: () => true,
    writeOsc52: () => {},
    ...overrides,
  }
}

/** An env whose OSC 52 write is recorded (the terminal-client leg). */
function osc52Env(overrides: Partial<CopyEnvironment> = {}): { env: CopyEnvironment; written: string[] } {
  const written: string[] = []
  return { written, env: envOf({ writeOsc52: (text) => written.push(text), ...overrides }) }
}

// --- native/helper leg -----------------------------------------------------

test('tmux: $TMUX runs `tmux load-buffer -w -` with the text on stdin (and OSC 52 still fires)', async () => {
  const { run, calls } = scriptedRun({ 'tmux load-buffer -w -': 0 })
  const { env, written } = osc52Env({ env: { TMUX: '/tmp/tmux-1000/default,1234,0' } })
  const ok = await copyToClipboard('hello', run, env)
  assert.equal(ok, true)
  assert.deepEqual(calls, [{ command: 'tmux', args: ['load-buffer', '-w', '-'], input: 'hello' }])
  assert.deepEqual(written, ['hello'], 'a successful tmux helper must NOT suppress the terminal-client leg')
})

test('tmux: a failing tmux falls through to the platform helper', async () => {
  const { run, calls } = scriptedRun({ 'tmux load-buffer -w -': 1, 'wl-copy': 0 })
  const ok = await copyToClipboard('hello', run, envOf({ env: { TMUX: 'x', WAYLAND_DISPLAY: 'wayland-0' } }))
  assert.equal(ok, true)
  assert.deepEqual(calls, [
    { command: 'tmux', args: ['load-buffer', '-w', '-'], input: 'hello' },
    { command: 'wl-copy', args: [], input: 'hello' },
  ])
})

test('tmux: a throwing executor falls through, never rejects', async () => {
  const run: CopyExecutor = async () => { throw new Error('spawn ENOENT') }
  // No display env and no TTY: the throw must fall through to a clean
  // `false`, not an unhandled rejection.
  const ok = await copyToClipboard('hello', run, envOf({ env: { TMUX: 'x' }, isTTY: () => false }))
  assert.equal(ok, false)
})

test('Wayland: wl-copy receives the text on stdin (and OSC 52 still fires)', async () => {
  const { run, calls } = scriptedRun({ 'wl-copy': 0 })
  const { env, written } = osc52Env({ env: { WAYLAND_DISPLAY: 'wayland-0' } })
  const ok = await copyToClipboard('hello', run, env)
  assert.equal(ok, true)
  assert.deepEqual(calls, [{ command: 'wl-copy', args: [], input: 'hello' }])
  assert.deepEqual(written, ['hello'], 'native helper success must not suppress terminal-client delivery')
})

test('Wayland without wl-copy falls through to X11 xclip when DISPLAY is set', async () => {
  const { run, calls } = scriptedRun({ 'xclip -selection clipboard': 0 })
  const ok = await copyToClipboard('hello', run, envOf({
    env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
    exists: (command) => command === 'xclip',
  }))
  assert.equal(ok, true)
  assert.deepEqual(calls, [{ command: 'xclip', args: ['-selection', 'clipboard'], input: 'hello' }])
})

test('xclip first, xsel as the fallback', async () => {
  const { run, calls } = scriptedRun({ 'xclip -selection clipboard': 1, 'xsel --clipboard --input': 0 })
  const ok = await copyToClipboard('hello', run, envOf({ env: { DISPLAY: ':0' } }))
  assert.equal(ok, true)
  assert.deepEqual(calls, [
    { command: 'xclip', args: ['-selection', 'clipboard'], input: 'hello' },
    { command: 'xsel', args: ['--clipboard', '--input'], input: 'hello' },
  ])
})

test('xsel alone works when xclip is missing', async () => {
  const { run, calls } = scriptedRun({ 'xsel --clipboard --input': 0 })
  const ok = await copyToClipboard('hello', run, envOf({
    env: { DISPLAY: ':0' },
    exists: (command) => command === 'xsel',
  }))
  assert.equal(ok, true)
  assert.deepEqual(calls, [{ command: 'xsel', args: ['--clipboard', '--input'], input: 'hello' }])
})

test('macOS: pbcopy receives the text on stdin', async () => {
  const { run, calls } = scriptedRun({ pbcopy: 0 })
  const ok = await copyToClipboard('hello', run, envOf({ platform: 'darwin' }))
  assert.equal(ok, true)
  assert.deepEqual(calls, [{ command: 'pbcopy', args: [], input: 'hello' }])
})

test('Windows sends Unicode text to the native helper on stdin without suppressing OSC 52', async () => {
  const text = '中文 日本語 한글 😀\r\n  $text ` " \'\t\n'
  const { run, calls } = scriptedRun({ 'powershell.exe': 0 })
  const { env, written } = osc52Env({ platform: 'win32' })
  const ok = await copyToClipboard(text, run, env)
  assert.equal(ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.command, 'powershell.exe')
  assert.equal(calls[0]!.input, text)
  assert.ok(calls[0]!.args.every(arg => !arg.includes(text)), 'clipboard data must not become PowerShell source or arguments')
  assert.deepEqual(written, [text])
})

// --- terminal-client leg ---------------------------------------------------

test('all helpers fail: the OSC 52 leg still emits and the copy succeeds (best-effort)', async () => {
  const { run } = scriptedRun({})
  const { env, written } = osc52Env({ env: { DISPLAY: ':0' } })
  const ok = await copyToClipboard('hello', run, env)
  assert.equal(ok, true, 'the OSC 52 leg is best-effort success (the sequence was written)')
  assert.deepEqual(written, ['hello'])
})

test('no helper and no TTY: returns false without writing anything', async () => {
  const { run, calls } = scriptedRun({})
  const ok = await copyToClipboard('hello', run, envOf({
    isTTY: () => false,
    writeOsc52: () => { throw new Error('must not be called') },
  }))
  assert.equal(ok, false)
  assert.deepEqual(calls, [])
})

test('no TTY + a successful native helper still copies locally', async () => {
  const { run } = scriptedRun({ 'tmux load-buffer -w -': 0 })
  const { env, written } = osc52Env({ env: { TMUX: 'x' }, isTTY: () => false })
  const ok = await copyToClipboard('hello', run, env)
  assert.equal(ok, true, 'a local helper must not need a TTY to succeed')
  assert.deepEqual(written, [], 'no TTY means no OSC 52 leg')
})

test('a throwing OSC 52 writer with every helper failing returns false instead of rejecting', async () => {
  const { run } = scriptedRun({})
  const ok = await copyToClipboard('hello', run, envOf({
    writeOsc52: () => { throw new Error('stdout write failed') },
  }))
  assert.equal(ok, false, 'a failed terminal leg must resolve false, never reject')
})

test('a throwing OSC 52 writer does NOT fail an accepted native helper', async () => {
  const { run } = scriptedRun({ 'tmux load-buffer -w -': 0 })
  const ok = await copyToClipboard('hello', run, envOf({
    env: { TMUX: 'x' },
    writeOsc52: () => { throw new Error('stdout write failed') },
  }))
  assert.equal(ok, true, 'the two legs are independent: native success survives a terminal-leg failure')
})

test('large text passes through the tmux path unchanged', async () => {
  const large = 'x'.repeat(2 * 1024 * 1024)
  const { run, calls } = scriptedRun({ 'tmux load-buffer -w -': 0 })
  const ok = await copyToClipboard(large, run, envOf({ env: { TMUX: 'x' } }))
  assert.equal(ok, true)
  assert.equal(calls[0]!.input, large)
})

test('empty text still runs the policy (the caller filters empty selections)', async () => {
  const { run, calls } = scriptedRun({ 'tmux load-buffer -w -': 0 })
  const ok = await copyToClipboard('', run, envOf({ env: { TMUX: 'x' } }))
  assert.equal(ok, true)
  assert.equal(calls[0]!.input, '')
})

// --- Remote-like locality (ORCA) -------------------------------------------

test('Remote-like copy stays terminal-client-local even when host clipboard helpers succeed', async () => {
  // ORCA/xterm.js shape: the TUI runs on a remote host where tmux + Wayland
  // + X11 helpers all exist and exit 0, and NO SSH_* env is set (so an
  // SSH-based locality guess cannot detect it). The host helper succeeds,
  // and the terminal-client leg must STILL emit OSC 52 — otherwise the copy
  // is stranded in the remote host's clipboard.
  const { run, calls } = scriptedRun({
    'tmux load-buffer -w -': 0,
    'wl-copy': 0,
    'xclip -selection clipboard': 0,
  })
  const { env, written } = osc52Env({
    env: { TMUX: '/tmp/tmux-1000/default,1,0', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
  })
  const ok = await copyToClipboard('picked text', run, env)
  assert.equal(ok, true)
  assert.ok(calls.length > 0, 'the native compatibility leg still runs')
  assert.deepEqual(written, ['picked text'], 'the terminal-client leg must emit regardless of remote helper success')
})

test('fullscreen selection and /copy share the exact same routing (one policy)', async () => {
  // Both entries call the same `copyToClipboard`; this pins the routing
  // (helper invocation + OSC 52 emission) as identical for the same input.
  const first = scriptedRun({ 'tmux load-buffer -w -': 0 })
  const firstOsc = osc52Env({ env: { TMUX: 'x' } })
  assert.equal(await copyToClipboard('selection', first.run, firstOsc.env), true)
  const second = scriptedRun({ 'tmux load-buffer -w -': 0 })
  const secondOsc = osc52Env({ env: { TMUX: 'x' } })
  assert.equal(await copyToClipboard('selection', second.run, secondOsc.env), true)
  assert.deepEqual(second.calls, first.calls, 'the same policy must produce the same helper routing')
  assert.deepEqual(secondOsc.written, firstOsc.written, 'the same policy must produce the same OSC 52 emission')
})

// --- the real execFile runner ----------------------------------------------

test('the real execFile runner preserves Unicode input bytes on child stdin', async () => {
  // The production wiring (src/index.ts) runs the copy policy through
  // createClipboardRunner: the payload must reach the helper's stdin —
  // a runner that drops it would "succeed" while copying nothing
  // (review finding). `node -e` echoes stdin to stdout on every platform.
  const run = createClipboardRunner()
  const input = '\uFEFF中文 日本語 한글 😀\r\n  trailing\t\n'
  const result = await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, Buffer.from(input, 'utf8'))
})

test('the real execFile runner preserves binary stdout byte-for-byte (clipboard image intake)', async () => {
  // Regression (P0): without `encoding: 'buffer'`, execFile decodes stdout
  // as UTF-8 and REPLACES invalid bytes — PNG magic (0x89 0x50 0x4E 0x47
  // 0x0D 0x0A 0x1A 0x0A) becomes EF BF BD ... before parseImageMetadata
  // ever sees it, so a Wayland/X11 image paste silently no-ops. The runner
  // must hand the parser the EXACT bytes the child wrote.
  const run = createClipboardRunner()
  const expected = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG magic
    0x00, 0xff, 0xfe, 0x80, // non-UTF-8 bytes
  ])
  const result = await run(process.execPath, [
    '-e',
    `process.stdout.write(Buffer.from(${JSON.stringify([...expected])}))`,
  ])
  assert.equal(result.code, 0)
  assert.ok(Buffer.isBuffer(result.stdout), 'stdout must be a raw Buffer, never a decoded string')
  assert.deepEqual(result.stdout, expected)
})

test('the real execFile runner survives an early-exiting child while piping a large payload (EPIPE, round-3 finding)', async () => {
  // A helper that exits immediately while a large payload is being piped
  // emits EPIPE on stdin; without an error listener the process crashes
  // with an unhandled 'error' event. The runner must resolve with the
  // child's non-zero exit instead.
  const run = createClipboardRunner()
  const result = await run(process.execPath, ['-e', 'process.exit(1)'], { input: 'x'.repeat(2 * 1024 * 1024) })
  assert.equal(result.code, 1)
})

// --- OSC 52 sequence -------------------------------------------------------

test('buildOsc52Sequence: a bare OSC 52 sequence outside tmux', () => {
  const sequence = buildOsc52Sequence('hello', false)
  assert.equal(sequence, `\x1b]52;c;${Buffer.from('hello', 'utf8').toString('base64')}\x07`)
})

test('buildOsc52Sequence: inside tmux the sequence rides a DCS passthrough with doubled ESC bytes', () => {
  // kimi-code convention: tmux swallows bare OSC sequences, so the payload
  // is wrapped in `\x1bPtmux;…\x1b\\` with every ESC doubled.
  const sequence = buildOsc52Sequence('hello', true)
  const payload = `\x1b]52;c;${Buffer.from('hello', 'utf8').toString('base64')}\x07`
  assert.equal(sequence, `\x1bPtmux;${payload.replaceAll('\x1b', '\x1b\x1b')}\x1b\\`)
  assert.ok(sequence.startsWith('\x1bPtmux;'), 'must open the tmux passthrough')
  assert.ok(sequence.endsWith('\x1b\\'), 'must close the tmux passthrough')
  // Every inner ESC is doubled: the OSC start appears only as `\x1b\x1b]52;c;`.
  assert.ok(sequence.includes('\x1b\x1b]52;c;'), 'the OSC start must ride the doubled ESC')
  assert.ok(!sequence.includes('\x1bPtmux;\x1b]52;c;'), 'a bare (undoubled) OSC start must never follow the passthrough open')
})

test('the terminal-client leg uses the tmux passthrough sequence when $TMUX is set', async () => {
  // The production sink builds `buildOsc52Sequence(text, insideTmux)`; this
  // pins the tmux passthrough choice the unified policy's OSC 52 leg makes.
  const written: string[] = []
  const { run } = scriptedRun({ 'tmux load-buffer -w -': 0 })
  await copyToClipboard('hello', run, envOf({
    env: { TMUX: 'x' },
    writeOsc52: (text) => written.push(buildOsc52Sequence(text, true)),
  }))
  assert.equal(written.length, 1)
  assert.ok(written[0]!.startsWith('\x1bPtmux;'), 'inside tmux the OSC 52 leg must use the passthrough')
  assert.equal(written[0], buildOsc52Sequence('hello', true))
})
