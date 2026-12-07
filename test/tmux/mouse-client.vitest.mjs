/**
 * Real pointer delivery via a private tmux server; not a physical mouse or
 * product UI qualification.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const DRIVER = fileURLToPath(new URL('../../scripts/tmux/mouse-client.mjs', import.meta.url))
const POSIX = process.platform !== 'win32'

function driver(args, options = {}) {
  return spawnSync(process.execPath, [DRIVER, ...args], { encoding: 'utf8', timeout: 30_000, ...options })
}

/** Keep the private server in the worker's owned group, including when
 * the outer lane is interrupted before the test's cleanup hook can run. */
async function privateServer(t) {
  assert.equal(spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status, 0, 'real tmux required')
  assert.equal(spawnSync('python3', ['-c', 'import pty, termios'], { stdio: 'ignore' }).status, 0,
    'python3 with pty/termios required')
  const life = testLifecycle({ after: t.onTestFinished })
  const socket = 'mclient-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  const env = { ...process.env, TMUX_TMPDIR: tmpdir() }
  delete env.TMUX
  const tmux = args => spawnSync('tmux', ['-N', '-L', socket, ...args], { encoding: 'utf8', env })
  const checked = args => {
    const run = tmux(args)
    assert.equal(run.status, 0, args.join(' ') + ': ' + run.stderr)
    return run.stdout
  }
  const server = spawn('tmux', ['-D', '-f', '/dev/null', '-L', socket], { stdio: 'ignore', env })
  const serverClosed = new Promise(resolve => server.once('close', resolve))
  let socketPath
  let attached
  // Wait even if the separate server shutdown reports a failure.
  life.defer(async () => {
    if (attached) await waitForClose(attached.closed)
  })
  life.defer(async () => {
    // The direct handle remains authoritative even if startup failed before
    // the socket became available. Never start a replacement server.
    server.kill('SIGTERM')
    assert.equal(await waitForClose(serverClosed), 0, 'private tmux server exits')
    if (socketPath) rmSync(socketPath, { force: true })
  })
  await waitFor('private tmux server accepts commands', () =>
    tmux(['show-options', '-g']).status === 0)
  checked(['new-session', '-d', '-s', 'keeper', '-x', '20', '-y', '5', 'cat'])
  socketPath = checked(['display', '-p', '#{socket_path}']).trim()
  assert.notEqual(socketPath, '', 'tmux reports its own socket path')

  return {
    tmux,
    checked,
    pane: session => checked(['capture-pane', '-t', session, '-p']),
    driver: args => driver([...args, '--socket', socket], { env }),
    attach(session) {
      // Rows first: the former parser swallowed option values in this order.
      const child = spawn(process.execPath, [DRIVER, 'attach', session, '--rows', '15', '--cols', '70', '--socket', socket],
        { stdio: ['pipe', 'ignore', 'pipe'], env })
      let stderr = ''
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', chunk => { stderr += chunk })
      const closed = new Promise(resolve => child.once('close', resolve))
      attached = { child, closed, stderr: () => stderr }
      return attached
    },
  }
}

function bytePane(modes) {
  return "printf '" + modes + "'; python3 -u -c 'import sys; [print(repr(l)) for l in sys.stdin.buffer]'"
}

test('the driver refuses malformed input with usage and status 1', () => {
  for (const args of [[], ['poke', 's', '3', '3'], ['click', 's'], ['click', 's', '0', '5'],
    ['click', 's', '3', '3', '--cols', 'x'], ['click', 's', '3', '3', '--socket'],
    ['click', 's', '3', '3', '--socket', 'a/b']]) {
    const run = driver(args)
    assert.equal(run.status, 1, JSON.stringify(args))
    assert.match(run.stderr, /^mouse-client: usage: /)
  }
})

test.skipIf(!POSIX)('the driver refuses a missing session without creating it', { timeout: 50_000 }, async t => {
  const server = await privateServer(t)
  const missing = 'sb-no-such-tmux-session'
  const run = server.driver(['click', missing, '3', '3'])
  assert.equal(run.status, 1)
  assert.match(run.stderr, /no tmux session named/)
  assert.notEqual(server.tmux(['has-session', '-t', missing]).status, 0)
})

test.skipIf(!POSIX)('real click reaches a mouse-mode pane, but not a plain pane', { timeout: 80_000 }, async t => {
  const server = await privateServer(t)
  server.checked(['set', '-g', 'mouse', 'on'])
  for (const [session, modes] of [
    ['roundtrip', '\\033[?1003h\\033[?1006h'], ['plain', ''],
  ]) {
    server.checked(['new-session', '-d', '-s', session, '-x', '100', '-y', '30', bytePane(modes)])
    server.checked(['set-option', '-t', session, 'window-size', 'manual'])
    const click = server.driver(['click', session, '6', '5', '--cols', '100', '--rows', '31'])
    assert.equal(click.status, 0, click.stderr)
    const pane = server.pane(session)
    if (modes) assert.match(pane, /\^\[\[<0;6;5M\^\[\[<0;6;5m/)
    else assert.doesNotMatch(pane, /\^\[\[</)
  }
})

test.skipIf(!POSIX)('real attach honors geometry, forwards successive chunks past its start deadline, and exits on EOF', { timeout: 90_000 }, async t => {
  const server = await privateServer(t)
  const session = 'stream'
  server.checked(['set', '-g', 'mouse', 'on'])
  server.checked(['new-session', '-d', '-s', session, '-x', '70', '-y', '14', bytePane('\\033[?1003h\\033[?1006h')])
  server.checked(['set-option', '-t', session, 'window-size', 'manual'])
  server.checked(['resize-window', '-t', session, '-x', '70', '-y', '14'])
  const { child, closed, stderr } = server.attach(session)
  await waitFor('the real client is attached at 70x15', () =>
    server.tmux(['list-clients', '-t', session, '-F', '#{client_width}x#{client_height}']).stdout.trim() === '70x15')
  for (const half of ['0;6;5M', '0;6;5m']) {
    child.stdin.write('\x1b[<' + half)
    await waitFor('the pane received ' + half, () => server.pane(session).includes('^[[<' + half))
  }
  // The contract is the window past the driver's own eight-second START deadline.
  await new Promise(resolve => setTimeout(resolve, 9_000)) // reason: verify an established stream outlives its start deadline
  child.stdin.write('\x1b[<0;5;5M')
  await waitFor('a new half arrives after the start deadline', () => server.pane(session).includes('^[[<0;5;5M'))
  child.stdin.end()
  assert.equal(await waitForClose(closed), 0, stderr())
})

test.skipIf(!POSIX)('a dying session makes an established open stream fail', { timeout: 35_000 }, async t => {
  const server = await privateServer(t)
  const session = 'dying'
  server.checked(['set', '-g', 'mouse', 'on'])
  server.checked(['new-session', '-d', '-s', session, '-x', '70', '-y', '14', bytePane('\\033[?1003h\\033[?1006h')])
  const { child, closed, stderr } = server.attach(session)
  child.stdin.write('\x1b[<0;6;5M')
  await waitFor('the established stream forwarded a half', () => server.pane(session).includes('^[[<0;6;5M'))
  server.checked(['kill-session', '-t', session])
  const code = await waitForClose(closed)
  assert.equal(code, 1, stderr())
  assert.match(stderr(), /mouse-client: .*(exited|ended|did not attach)/)
})

/** Bounded observation of the actual external pane/client. */
async function waitFor(what, predicate) {
  const deadline = Date.now() + 15_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what)
    await new Promise(resolve => setTimeout(resolve, 50)) // reason: external pane observation
  }
}

async function waitForClose(closed) {
  let timer
  try {
    return await Promise.race([
      closed,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('driver did not settle')), 15_000) // reason: bounded terminal observation
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
