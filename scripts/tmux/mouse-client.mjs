#!/usr/bin/env node
/**
 * A REAL attached tmux client that carries pointer input to a pane.
 *
 * tmux owns a pane's mouse mode: it forwards mouse events to a pane only when
 * the program in it enabled the official mouse modes AND the event arrives
 * through an attached client. Bytes written straight to the pane's stdin never
 * reach the application's mouse route — tmux's key parser consumes or
 * re-encodes them as keyboard text.
 *
 * This driver creates the real route:
 *
 *   SGR mouse bytes → pty MASTER of a real `tmux attach-session` client
 *                   → tmux decodes the client's mouse (mouse forwarding on)
 *                   → forwards it to the pane the client is looking at
 *
 * It needs no npm dependency: the pty is created with the system `python3`
 * (`pty`/`termios` are in its standard library) because BSD `script(1)`
 * refuses a FIFO/socket stdin and `node-pty` is not a dependency of this
 * repository (see `scripts/lib/pty-script.mjs` for the Darwin stdin limit).
 *
 * INPUT PROVENANCE: every sequence this driver sends is CONTROL-INJECTED. It
 * travels the same route a terminal's pointer takes, but it is NOT a physical
 * OS mouse. State that provenance in any evidence produced with it.
 *
 * WHAT A ZERO EXIT PROVES: the client really attached and every byte of this
 * process's stdin was written to its pty master. It does NOT prove the pane's
 * program received or acted on a sequence — confirm that through the pane's
 * own authoritative sink (a Host readback, a persisted registry, a capture).
 *
 * Usage:
 *   node scripts/tmux/mouse-client.mjs attach <session> [--cols N] [--rows N]
 *       Attaches a client and forwards everything read on THIS process's stdin
 *       to the client's pty master until stdin closes, then detaches. The
 *       session may stream for any duration: only the START is time-bounded.
 *       Use a regular FILE as the driver's stdin when the caller's own stdin
 *       is a pipe:
 *
 *         printf '\033[<0;6;5M' > /tmp/press.bin
 *         node scripts/tmux/mouse-client.mjs attach sb-5 < /tmp/press.bin
 *
 *   node scripts/tmux/mouse-client.mjs click <session> <x> <y> [--cols N] [--rows N]
 *       ONE click (press + release) at the given 1-BASED client cell, then
 *       detaches. `x`/`y` are terminal cells of the attached client, i.e. the
 *       pane's cells when the client shows one pane plus the status line.
 *
 *   node scripts/tmux/mouse-client.mjs press <session> <x> <y> [--cols N] [--rows N]
 *   node scripts/tmux/mouse-client.mjs release <session> <x> <y> [--cols N] [--rows N]
 *       ONE half of a gesture, for stale/resize negatives: press, change the
 *       page/viewport, then release elsewhere or after a resize.
 *
 * `--cols`/`--rows` size the CLIENT (the pane plus one row for tmux's status
 * line). They are accepted for every verb, including `attach`.
 *
 * Preconditions (the caller owns them):
 *   - tmux mouse forwarding is on: `tmux set -g mouse on`
 *   - the program in the target pane enabled a mouse mode (SGR `?1006h` with
 *     `?1000h`/`?1002h`/`?1003h`); tmux forwards nothing to a pane that did not
 *   - nothing else is attached to the session: the FIRST attached client owns
 *     the pane size, so attach this driver BEFORE any other client, and pin the
 *     window (`window-size manual`) when the pane must keep its geometry
 *
 * Exit status: 0 when the client attached and every byte was forwarded; 1 with
 * a message on `stderr` when the arguments are malformed, python3/tmux is
 * unavailable, the session does not exist, the client did not attach in time,
 * a write failed or the client exited before stdin closed.
 *
 * @module @xmoon76/dsh-pi-tui/tooling/tmux-mouse-client
 */

import { spawn, spawnSync } from 'node:child_process'

const USAGE = 'usage: mouse-client.mjs <attach|click|press|release> <session> [x y] [--cols N] [--rows N]'
const ATTACH_TIMEOUT_MS = 8_000

function parseArgs(argv) {
  const [verb, session, ...rest] = argv
  if (verb === undefined || session === undefined) throw new Error(USAGE)
  if (!['attach', 'click', 'press', 'release'].includes(verb)) throw new Error(USAGE)
  let cols = 100
  let rows = 30
  let cell
  const remaining = [...rest]
  // Options are consumed by NAME for every verb, so `attach --cols 100` never
  // mistakes an option value for a coordinate.
  while (remaining.length > 0) {
    const head = remaining.shift()
    if (head === '--cols') {
      cols = Number(remaining.shift())
    } else if (head === '--rows') {
      rows = Number(remaining.shift())
    } else if (cell === undefined && verb !== 'attach') {
      cell = { x: Number(head), y: Number(remaining.shift()) }
    } else {
      throw new Error(USAGE)
    }
  }
  if (!Number.isInteger(cols) || cols < 20 || !Number.isInteger(rows) || rows < 5) throw new Error(USAGE)
  if (verb !== 'attach') {
    if (cell === undefined || !Number.isInteger(cell.x) || !Number.isInteger(cell.y) || cell.x < 1 || cell.y < 1) {
      throw new Error(USAGE)
    }
  }
  return { verb, session, cell, cols, rows }
}

/** The pty client. Kept as ONE python program: no helper files, no npm deps.
 *  It reports `ready` on stdout once tmux lists THIS process as an attached
 *  client (an observable fact, not a delay), forwards stdin to the pty master
 *  until EOF, and exits non-zero on any write failure. */
const PTY_CLIENT = String.raw`
import os, pty, sys, time, subprocess, fcntl, termios, struct
session, cols, rows = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
env = dict(os.environ, TERM='xterm-256color')
client = subprocess.Popen(['tmux', 'attach-session', '-t', session], stdin=slave, stdout=slave, stderr=slave, env=env, start_new_session=True)
os.close(slave)
deadline = time.time() + 8
while True:
    listing = subprocess.run(['tmux', 'list-clients', '-F', '#{client_pid}', '-t', session], capture_output=True, text=True).stdout
    if str(client.pid) in listing.split():
        break
    if client.poll() is not None or time.time() > deadline:
        sys.exit(3)
    time.sleep(0.05)
sys.stdout.write('ready\n')
sys.stdout.flush()
try:
    while True:
        data = sys.stdin.buffer.read1(4096)
        if not data: break
        os.write(master, data)
        # A client that lost its session (or exited for any other reason) can no
        # longer carry input: report it instead of writing into a dead pty.
        if client.poll() is not None:
            sys.stderr.write('mouse-client: the tmux client exited before the input was fully forwarded\n')
            sys.exit(4)
except OSError as error:
    sys.stderr.write('mouse-client: pty write failed: %s\n' % error)
    client.terminate()
    sys.exit(4)
client.terminate()
`

/** The single SGR sequence of one mouse half (button 0 = the primary button). */
function sgr(kind, x, y) {
  const release = kind === 'release' ? 'm' : 'M'
  return `\x1b[<0;${x};${y}${release}`
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`mouse-client: ${error.message}\n`)
    process.exitCode = 1
    return
  }
  const { verb, session, cell, cols, rows } = args
  if (spawnSync('python3', ['-c', 'import pty, termios'], { stdio: 'ignore' }).status !== 0) {
    process.stderr.write('mouse-client: python3 with the pty/termios modules is required (no npm pty dependency is used)\n')
    process.exitCode = 1
    return
  }
  if (spawnSync('tmux', ['has-session', `-t=${session}`], { stdio: 'ignore' }).status !== 0) {
    process.stderr.write(`mouse-client: no tmux session named "${session}"\n`)
    process.exitCode = 1
    return
  }
  const child = spawn('python3', ['-c', PTY_CLIENT, session, String(cols), String(rows)], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  let ready = false
  let stdout = ''
  // The START is time-bounded: the client must become observable as attached.
  // Once it is, the session lives until stdin closes (or the client exits).
  const startup = setTimeout(() => {
    process.stderr.write(`mouse-client: the client did not attach within ${ATTACH_TIMEOUT_MS}ms\n`)
    child.kill()
    process.exitCode = 1
  }, ATTACH_TIMEOUT_MS)
  child.stdout.on('data', (chunk) => {
    stdout += chunk
    if (!ready && stdout.includes('ready\n')) {
      ready = true
      clearTimeout(startup)
      if (verb === 'attach') {
        process.stdin.pipe(child.stdin)
      } else if (verb === 'click') {
        child.stdin.write(sgr('press', cell.x, cell.y))
        setTimeout(() => {
          child.stdin.write(sgr('release', cell.x, cell.y))
          child.stdin.end()
        }, 250)
      } else {
        child.stdin.write(sgr(verb, cell.x, cell.y))
        child.stdin.end()
      }
    }
  })
  child.on('exit', (code) => {
    clearTimeout(startup)
    if (!ready) {
      if (code !== 0) process.exitCode = 1
      return
    }
    if (code !== 0) {
      process.stderr.write(`mouse-client: the client exited with status ${code} before the input was fully forwarded\n`)
      process.exitCode = 1
    }
  })
  child.on('error', (error) => {
    clearTimeout(startup)
    process.stderr.write(`mouse-client: ${error.message}\n`)
    process.exitCode = 1
  })
}

main()
