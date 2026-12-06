/**
 * The tmux mouse-client driver contract.
 *
 * The argv cases are structural (every platform can reason about them); the
 * ROUND-TRIP cases run a REAL tmux server that this file owns on a PRIVATE
 * socket, so they never read or change an operator's tmux server or its global
 * options. A pane program that enabled the official mouse modes receives the
 * exact SGR sequence the driver injected through a real attached client — the
 * route a terminal's pointer takes. A pane that did NOT enable a mouse mode
 * receives nothing (tmux owns the pane's mouse mode), which is the negative
 * that makes the forwarding claim meaningful.
 *
 * @module @xmoon76/dsh-pi-tui/tooling/tmux-mouse-client.test
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import test from 'node:test'

const DRIVER = new URL('../../scripts/tmux/mouse-client.mjs', import.meta.url).pathname

const TMUX = spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0
const PYTHON_PTY = process.platform !== 'win32'
  && spawnSync('python3', ['-c', 'import pty, termios'], { stdio: 'ignore' }).status === 0
const REAL_TMUX = TMUX && PYTHON_PTY
const SKIP_REAL = !REAL_TMUX ? 'needs tmux and a python3 with pty/termios' : false

function driver(args, options = {}) {
  return spawnSync(process.execPath, [DRIVER, ...args], { encoding: 'utf8', timeout: 30_000, ...options })
}

/** A private tmux server owned by ONE test, addressed by its own socket NAME
 *  (`tmux -L NAME`). The name selects tmux's own socket namespace, so tmux
 *  keeps the socket in ITS platform-default directory: the test never names a
 *  path (a worktree path can overflow the OS's unix-socket limit), never
 *  touches the caller's server/sessions/global options, and gets a unique
 *  server per run. `kill()` removes it. */
function privateServer() {
  const socket = `mclient-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const env = { ...process.env }
  delete env.TMUX
  delete env.TMUX_TMPDIR
  const tmux = (args) => spawnSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', env })
  // A tmux SERVER exists only once something created a session: start it with a
  // detached keeper, so a later GLOBAL option can be set on the live server
  // (on tmux 3.5 `set -g` before any session fails).
  const keeper = `keeper-${Math.random().toString(36).slice(2, 8)}`
  const started = tmux(['new-session', '-d', '-s', keeper, '-x', '20', '-y', '5', 'cat'])
  assert.equal(started.status, 0, `the private tmux server starts: ${started.stderr}`)
  // The socket path is tmux's OWN answer, not a directory this test knows:
  // `kill-server` can leave the socket file behind, so it is removed by the
  // path tmux reports while the server is alive.
  const socketPath = tmux(['display', '-p', '#{socket_path}']).stdout.trim()
  assert.notEqual(socketPath, '', 'tmux reports its own socket path')
  return {
    env,
    socket,
    tmux,
    /** A GLOBAL option on THIS private server; its failure is never silent. */
    setGlobal: (name, value) => {
      const run = tmux(['set', '-g', name, value])
      assert.equal(run.status, 0, `tmux set -g ${name} ${value}: ${run.stderr}`)
    },
    pane: (session) => tmux(['capture-pane', '-t', session, '-p']).stdout,
    kill: () => {
      tmux(['kill-server'])
      rmSync(socketPath, { force: true })
    },
  }
}

function driverOn(server, args, options = {}) {
  return driver([...args, '--socket', server.socket], { ...options, env: server.env })
}

/** One pane program on a byte-logging reader: `modes` is the mouse-enable
 *  sequence it writes first, or '' for a pane that never enables the mouse. */
function bytePane(modes) {
  return `printf '${modes}'; python3 -u -c 'import sys; [print(repr(l)) for l in sys.stdin.buffer]'`
}

test('the driver refuses a malformed invocation with its usage line and status 1', () => {
  for (const args of [[], ['click'], ['poke', 's', '3', '3'], ['click', 's'], ['click', 's', '0', '5'], ['click', 's', '3', '3', '--cols', 'x'], ['click', 's', '3', '3', '--socket'], ['attach', 's', '--socket'], ['click', 's', '3', '3', '--socket', 'a/b']]) {
    const run = driver(args)
    assert.equal(run.status, 1, `${JSON.stringify(args)} exits 1`)
    assert.match(run.stderr, /^mouse-client: usage: /, `${JSON.stringify(args)} prints the usage`)
    assert.doesNotMatch(run.stderr, /at \w+ \(node:/, `${JSON.stringify(args)} prints no stack trace`)
  }
})

test('options are consumed by name for every verb: attach keeps --cols/--rows in either order, and a coordinate never eats an option value', async () => {
  if (!REAL_TMUX) return
  const server = privateServer()
  const session = 'opts'
  try {
    server.setGlobal('mouse', 'on')
    server.tmux(['new-session', '-d', '-s', session, '-x', '70', '-y', '14', bytePane('\\033[?1003h\\033[?1006h')])
    server.tmux(['set-option', '-t', session, 'window-size', 'manual'])
    for (const optionArgs of [['--cols', '70', '--rows', '15'], ['--rows', '15', '--cols', '70']]) {
      // `--rows` FIRST is the ordering that used to swallow the option values.
      const attach = spawn(process.execPath, [DRIVER, 'attach', session, ...optionArgs, '--socket', server.socket], { stdio: ['pipe', 'ignore', 'pipe'], env: server.env })
      const exited = new Promise((resolve) => attach.on('exit', resolve))
      // The REAL client geometry, read from tmux while THIS driver's client is attached.
      await waitFor(`the client of ${optionArgs.join(' ')} is attached at 70x15`, () =>
        server.tmux(['list-clients', '-t', session, '-F', '#{client_width}x#{client_height}']).stdout.trim() === '70x15')
      attach.stdin.end()
      assert.equal(await exited, 0)
    }
  } finally {
    server.kill()
  }
})

test('the driver refuses a session that does not exist instead of creating one', () => {
  if (!TMUX) return
  const server = privateServer()
  try {
    server.tmux(['new-session', '-d', '-s', 'present', 'cat -v'])
    const run = driverOn(server, ['click', 'sb-no-such-tmux-session', '3', '3'])
    assert.equal(run.status, 1)
    assert.match(run.stderr, /no tmux session named/)
  } finally {
    server.kill()
  }
})

test('real tmux: an injected click reaches a mouse-mode pane as the exact SGR sequence, and a plain pane receives nothing', { skip: SKIP_REAL }, () => {
  const server = privateServer()
  const session = 'roundtrip'
  try {
    server.setGlobal('mouse', 'on')
    server.tmux(['new-session', '-d', '-s', session, '-x', '100', '-y', '30', bytePane('\\033[?1003h\\033[?1006h')])
    server.tmux(['set-option', '-t', session, 'window-size', 'manual'])
    // The client is sized as the pane plus the status line, so the attach
    // changes no geometry.
    const click = driverOn(server, ['click', session, '6', '5', '--cols', '100', '--rows', '31'])
    assert.equal(click.status, 0, `the click driver exits 0: ${click.stderr}`)
    const pane = server.pane(session)
    assert.match(pane, /\^\[\[<0;6;5M\^\[\[<0;6;5m/, `the mouse-mode pane received the injected press AND release:\n${pane}`)

    // Negative: the SAME injection into a pane that never enabled a mouse mode
    // reaches nothing — tmux owns the pane's mouse mode.
    const plain = 'plain'
    server.tmux(['new-session', '-d', '-s', plain, '-x', '100', '-y', '30', bytePane('')])
    server.tmux(['set-option', '-t', plain, 'window-size', 'manual'])
    assert.equal(driverOn(server, ['click', plain, '6', '5', '--cols', '100', '--rows', '31']).status, 0)
    const plainPane = server.pane(plain)
    assert.doesNotMatch(plainPane, /\^\[\[</, `a pane without a mouse mode received no mouse sequence:\n${plainPane}`)
  } finally {
    server.kill()
  }
})

test('real tmux: attach streams EVERY stdin chunk to the client until EOF, a long session outlives the start deadline, and a non-default geometry is real', { skip: SKIP_REAL }, async () => {
  const server = privateServer()
  const session = 'stream'
  // Owned here so a failure path can always reap this case's own driver.
  let attach
  try {
    server.setGlobal('mouse', 'on')
    // A NON-default pane geometry (the default client is 100x30).
    server.tmux(['new-session', '-d', '-s', session, '-x', '70', '-y', '14', bytePane('\\033[?1003h\\033[?1006h')])
    server.tmux(['set-option', '-t', session, 'window-size', 'manual'])
    server.tmux(['resize-window', '-t', session, '-x', '70', '-y', '14'])
    // The client is 70x15: the pinned 70x14 pane plus the status line.
    attach = spawn(process.execPath, [DRIVER, 'attach', session, '--cols', '70', '--rows', '15', '--socket', server.socket], {
      stdio: ['pipe', 'ignore', 'pipe'], env: server.env,
    })
    let stderr = ''
    attach.stderr.on('data', (chunk) => { stderr += chunk })
    const exited = new Promise((resolve) => attach.on('exit', resolve))
    // The REAL client geometry is read while the client is attached: tmux
    // reports the client's own size, which proves the options were applied.
    await waitFor('the driver client is attached', () => server.tmux(['list-clients', '-t', session]).stdout.includes('70x15'))
    const geometry = server.tmux(['list-clients', '-t', session, '-F', '#{client_width}x#{client_height}']).stdout.trim()
    assert.equal(geometry, '70x15', 'the attached client has the NON-default geometry from --cols/--rows')
    // Every next half is written only after the pane REALLY painted the
    // previous one (an observable signal): a driver that forwarded only its
    // first read would stall at the first wait.
    const halves = ['\x1b[<0;6;5M', '\x1b[<0;6;5m', '\x1b[<0;8;4M', '\x1b[<0;8;4m', '\x1b[<0;7;6M', '\x1b[<0;7;6m']
    const received = () => (server.pane(session).match(/\^\[\[</g) ?? []).length
    for (const [index, half] of halves.entries()) {
      attach.stdin.write(half)
      await waitFor(`the pane received mouse half #${index + 1}`, () => received() >= index + 1)
    }
    // The start deadline is 8s: a session kept open well past it proves the
    // deadline bounds only the START, never an established stream.
    await new Promise((resolve) => setTimeout(resolve, 9_000)) // reason: the contract IS the window past the driver's own 8s start deadline
    attach.stdin.write('\x1b[<0;5;5M')
    await waitFor('a half written 9s into the session still arrives', () => received() >= 7)
    attach.stdin.end()
    assert.equal(await exited, 0, `the streaming attach exits 0: ${stderr}`)
  } finally {
    attach?.kill()
    server.kill()
  }
})

test('the driver fails honestly when the session dies while its stream is still open', { skip: SKIP_REAL }, async () => {
  const server = privateServer()
  const session = 'dying'
  // Owned here so a failure path can always reap this case's own driver.
  let attach
  try {
    server.setGlobal('mouse', 'on')
    server.tmux(['new-session', '-d', '-s', session, '-x', '70', '-y', '14', bytePane('\\033[?1003h\\033[?1006h')])
    attach = spawn(process.execPath, [DRIVER, 'attach', session, '--cols', '70', '--rows', '15', '--socket', server.socket], {
      stdio: ['pipe', 'ignore', 'pipe'], env: server.env,
    })
    let stderr = ''
    attach.stderr.setEncoding('utf8')
    attach.stderr.on('data', (chunk) => { stderr += chunk })
    // The diagnosis and the exit status are read after the child's stdio has
    // fully closed ('close', never a race with 'exit').
    const closed = new Promise((resolve) => attach.on('close', (code) => resolve(code)))
    // POSITIVE FIRST: one real mouse half reaches the pane, which proves THIS
    // driver's stream is established and forwarding (not merely that some
    // client appears in tmux's listing).
    attach.stdin.write('\x1b[<0;6;5M')
    await waitFor('the stream really forwards: the pane received the first half', () => server.pane(session).includes('^[[<0;6;5M'))
    // The session dies while the stream stays OPEN: no further input is ever
    // written, so only an owner that watches its own client can notice.
    server.tmux(['kill-session', '-t', session])
    const code = await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve('no-settlement'), 15_000))]) // reason: bounded window for the settlement; a hang is a failure
    assert.notEqual(code, 'no-settlement', 'the driver settles instead of hanging while its stdin stays open')
    assert.notEqual(code, 0, `a stream whose session died settles non-zero (code ${code}): ${stderr}`)
    assert.match(stderr, /mouse-client: .*(exited|ended|did not attach)/, `the failure carries its actual diagnosis: ${JSON.stringify(stderr)}`)
  } finally {
    attach?.kill()
    server.kill()
  }
})

/** A bounded read-only sample of an external process's observable state (the
 *  pane's painted bytes, tmux's own client listing): there is no event to
 *  subscribe to across the tmux boundary, so the contract IS the observation
 *  window. */
async function waitFor(what, predicate) {
  const deadline = Date.now() + 15_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50)) // reason: bounded observation of an external pane
  }
}
