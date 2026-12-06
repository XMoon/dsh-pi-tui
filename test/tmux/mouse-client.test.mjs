/**
 * The tmux mouse-client driver contract.
 *
 * The argv cases are structural (every platform can reason about them); the
 * ROUND-TRIP case runs a real tmux server for the CURRENT platform: a pane
 * program that enabled the official mouse modes receives the exact SGR
 * sequence the driver injected through a real attached client — the route a
 * terminal's pointer takes. A pane that did NOT enable a mouse mode receives
 * nothing (tmux owns the pane's mouse mode), which is the negative that makes
 * the forwarding claim meaningful.
 *
 * @module @xmoon76/dsh-pi-tui/tooling/tmux-mouse-client.test
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import test from 'node:test'

const DRIVER = new URL('../../scripts/tmux/mouse-client.mjs', import.meta.url).pathname

const TMUX = spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0
const PYTHON_PTY = process.platform !== 'win32'
  && spawnSync('python3', ['-c', 'import pty, termios'], { stdio: 'ignore' }).status === 0
const REAL_TMUX = TMUX && PYTHON_PTY
const SKIP_REAL = !REAL_TMUX ? 'needs tmux and a python3 with pty/termios' : false

/** A bounded read-only sample of an external process's observable state (the
 *  pane's painted bytes): there is no event to subscribe to across the tmux
 *  boundary, so the contract IS the observation window. */
async function waitFor(what, predicate) {
  const deadline = Date.now() + 15_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50)) // reason: bounded observation of an external pane
  }
}

/** The caller's GLOBAL tmux mouse option, saved before a test turns it on and
 *  restored after, so the test never changes another operator's session. */
function mouseOption() {
  const shown = spawnSync('tmux', ['show', '-gv', 'mouse'], { encoding: 'utf8' }).stdout.trim()
  return shown === 'on' || shown === 'off' ? shown : undefined
}

function driver(args) {
  return spawnSync(process.execPath, [DRIVER, ...args], { encoding: 'utf8', timeout: 20_000 })
}

/** One pane program on a byte-logging reader: `modes` is the mouse-enable
 *  sequence it writes first, or '' for a pane that never enables the mouse. */
function bytePane(modes) {
  return `printf '${modes}'; python3 -u -c 'import sys; [print(repr(l)) for l in sys.stdin.buffer]'`
}

test('the driver refuses a malformed invocation with its usage line and status 1', () => {
  for (const args of [[], ['click'], ['poke', 's', '3', '3'], ['click', 's'], ['click', 's', '0', '5'], ['click', 's', '3', '3', '--cols', 'x']]) {
    const run = driver(args)
    assert.equal(run.status, 1, `${JSON.stringify(args)} exits 1`)
    assert.match(run.stderr, /^mouse-client: usage: /, `${JSON.stringify(args)} prints the usage`)
    assert.doesNotMatch(run.stderr, /at \w+ \(node:/, `${JSON.stringify(args)} prints no stack trace`)
  }
})

test('the driver refuses a session that does not exist instead of creating one', () => {
  if (!TMUX) return
  const run = driver(['click', 'sb-no-such-tmux-session', '3', '3'])
  assert.equal(run.status, 1)
  assert.match(run.stderr, /no tmux session named/)
})

test('real tmux: an injected click reaches a mouse-mode pane as the exact SGR sequence, and a plain pane receives nothing', { skip: SKIP_REAL }, () => {
  const session = `mclient-${process.pid}`
  const cleanup = () => spawnSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' })
  cleanup()
  // The mouse option is GLOBAL on the caller's tmux server: save it and
  // restore it, so this test never leaves another operator's session changed.
  const before = mouseOption()
  try {
    spawnSync('tmux', ['set -g', 'mouse', 'on'], { stdio: 'ignore' })
    spawnSync('tmux', ['new-session', '-d', '-s', session, '-x', '100', '-y', '30', bytePane('\\033[?1003h\\033[?1006h')], { stdio: 'ignore' })
    spawnSync('tmux', ['set-option', '-t', session, 'window-size', 'manual'], { stdio: 'ignore' })
    // The client is sized as the pane plus the status line, so the attach
    // changes no geometry.
    const click = driver(['click', session, '6', '5', '--cols', '100', '--rows', '31'])
    assert.equal(click.status, 0, `the click driver exits 0: ${click.stderr}`)
    const pane = spawnSync('tmux', ['capture-pane', '-t', session, '-p'], { encoding: 'utf8' }).stdout
    assert.match(pane, /\^\[\[<0;6;5M\^\[\[<0;6;5m/, `the mouse-mode pane received the injected press AND release:\n${pane}`)

    // Negative: the SAME injection into a pane that never enabled a mouse mode
    // reaches nothing — tmux owns the pane's mouse mode.
    const plain = `${session}-plain`
    spawnSync('tmux', ['new-session', '-d', '-s', plain, '-x', '100', '-y', '30', bytePane('')], { stdio: 'ignore' })
    try {
      spawnSync('tmux', ['set-option', '-t', plain, 'window-size', 'manual'], { stdio: 'ignore' })
      assert.equal(driver(['click', plain, '6', '5', '--cols', '100', '--rows', '31']).status, 0)
      const plainPane = spawnSync('tmux', ['capture-pane', '-t', plain, '-p'], { encoding: 'utf8' }).stdout
      assert.doesNotMatch(plainPane, /\^\[\[</, `a pane without a mouse mode received no mouse sequence:\n${plainPane}`)
    } finally {
      spawnSync('tmux', ['kill-session', '-t', plain], { stdio: 'ignore' })
    }
  } finally {
    cleanup()
    if (before !== undefined) spawnSync('tmux', ['set', '-g', 'mouse', before], { stdio: 'ignore' })
  }
})

test('real tmux: attach streams EVERY stdin chunk to the client, not only the first', { skip: SKIP_REAL }, async () => {
  const session = `mclient-stream-${process.pid}`
  const cleanup = () => spawnSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' })
  cleanup()
  const before = mouseOption()
  try {
    spawnSync('tmux', ['set', '-g', 'mouse', 'on'], { stdio: 'ignore' })
    spawnSync('tmux', ['new-session', '-d', '-s', session, '-x', '100', '-y', '30', bytePane('\\033[?1003h\\033[?1006h')], { stdio: 'ignore' })
    spawnSync('tmux', ['set-option', '-t', session, 'window-size', 'manual'], { stdio: 'ignore' })
    // THREE gestures arrive as separate stdin writes, and every next half is
    // written only after the pane REALLY received the previous one (an
    // observable signal): a driver that forwarded only its first read would
    // stall at the first wait instead of passing.
    const halves = ['\x1b[<0;6;5M', '\x1b[<0;6;5m', '\x1b[<0;8;4M', '\x1b[<0;8;4m', '\x1b[<0;7;6M', '\x1b[<0;7;6m']
    const attach = spawn(process.execPath, [DRIVER, 'attach', session, '--cols', '100', '--rows', '31'], { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    attach.stderr.on('data', (chunk) => { stderr += chunk })
    const exited = new Promise((resolve) => attach.on('exit', resolve))
    const received = () => (spawnSync('tmux', ['capture-pane', '-t', session, '-p'], { encoding: 'utf8' }).stdout.match(/\^\[\[</g) ?? []).length
    for (const [index, half] of halves.entries()) {
      attach.stdin.write(half)
      await waitFor(`the pane received mouse half #${index + 1}`, () => received() >= index + 1)
    }
    attach.stdin.end()
    assert.equal(await exited, 0, `the streaming attach exits 0: ${stderr}`)
    const pane = spawnSync('tmux', ['capture-pane', '-t', session, '-p'], { encoding: 'utf8' }).stdout
    assert.match(pane, /<0;6;5M/, 'the first gesture arrived')
    assert.match(pane, /<0;8;4M/, 'the second gesture arrived too')
    assert.match(pane, /<0;7;6M/, 'and the third')
  } finally {
    cleanup()
    if (before !== undefined) spawnSync('tmux', ['set', '-g', 'mouse', before], { stdio: 'ignore' })
  }
})
