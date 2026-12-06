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
 * `--socket NAME` works on an ISOLATED server: every tmux call this driver
 * makes (including its python client's) goes to `tmux -L NAME` instead of the
 * default server. The NAME names a socket, not a path — tmux keeps it in its
 * own platform-default directory — so a caller gets a private server without
 * choosing (or overflowing) a socket path.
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

const USAGE = 'usage: mouse-client.mjs <attach|click|press|release> <session> [x y] [--cols N] [--rows N] [--socket NAME]'

function parseArgs(argv) {
  const [verb, session, ...rest] = argv
  if (verb === undefined || session === undefined) throw new Error(USAGE)
  if (!['attach', 'click', 'press', 'release'].includes(verb)) throw new Error(USAGE)
  let cols = 100
  let rows = 30
  let socket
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
    } else if (head === '--socket') {
      const value = remaining.shift()
      if (value === undefined || value === '') throw new Error(USAGE)
      socket = value
    } else if (cell === undefined && verb !== 'attach') {
      cell = { x: Number(head), y: Number(remaining.shift()) }
    } else {
      throw new Error(USAGE)
    }
  }
  if (!Number.isInteger(cols) || cols < 20 || !Number.isInteger(rows) || rows < 5) throw new Error(USAGE)
  // A socket NAME is a tmux (-L) identifier, never a path.
  if (socket !== undefined && (socket === '' || socket.includes('/'))) throw new Error(USAGE)
  if (verb !== 'attach') {
    if (cell === undefined || !Number.isInteger(cell.x) || !Number.isInteger(cell.y) || cell.x < 1 || cell.y < 1) {
      throw new Error(USAGE)
    }
  }
  return { verb, session, cell, cols, rows, socket }
}

/** The ONE pty owner, kept as a single python program (no helper files, no
 *  npm deps). It owns the real `tmux attach-session` client end to end:
 *
 *  - START is bounded and observable: it reports `ready` only once tmux lists
 *    THIS client as attached, or exits with a stated reason.
 *  - The ESTABLISHED stream watches stdin, the client process AND the pty
 *    output at the same time (one select loop): input is forwarded, the
 *    client's screen output is drained so a long session never blocks, and a
 *    client/session that dies is noticed while stdin stays open — not only on
 *    the next user write.
 *  - EVERY ending (stdin EOF, client exit, failed write, start timeout) goes
 *    through the same settlement: this driver's own client is terminated and
 *    reaped, the master fd is closed, and a transport that ended before the
 *    input was fully forwarded exits non-zero with a reason.
 *
 *  Exit codes: 0 = attached and fully forwarded until EOF; 3 = not attached
 *  within the start window; 4 = the transport ended early. */
const PTY_CLIENT = String.raw`
import errno, os, pty, select, subprocess, sys, time, fcntl, termios, struct
session, cols, rows, socket = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
# The isolated server's socket NAME (tmux -L), or [] for the default server.
server = ['-L', socket] if socket else []
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
client = subprocess.Popen(
    ['tmux'] + server + ['attach-session', '-t', session],
    stdin=slave, stdout=slave, stderr=slave,
    env=dict(os.environ, TERM='xterm-256color'), start_new_session=True)
os.close(slave)

def finish(reason):
    # The ONE settlement: reap this driver's own client, close the master, report.
    if client.poll() is None:
        client.terminate()
        try:
            client.wait(timeout=3)
        except subprocess.TimeoutExpired:
            client.kill()
            client.wait()
    os.close(master)
    if reason is not None:
        sys.stderr.write('mouse-client: %s\n' % reason)
        sys.exit(4)
    sys.exit(0)

# START: bounded and observable.
deadline = time.time() + 8
while True:
    listing = subprocess.run(['tmux'] + server + ['list-clients', '-F', '#{client_pid}', '-t', session],
                             capture_output=True, text=True).stdout
    if str(client.pid) in listing.split():
        break
    if client.poll() is not None:
        finish('the tmux client exited (status %s) before it attached' % client.returncode)
    if time.time() > deadline:
        finish('the client did not attach within 8s')
    time.sleep(0.05)
sys.stdout.write('ready\n')
sys.stdout.flush()

# ESTABLISHED: stdin, the client and the pty output, watched together.
stdin_fd = sys.stdin.fileno()
stdin_open = True
os.set_blocking(stdin_fd, False)
while True:
    watched = ([stdin_fd] if stdin_open else []) + [master]
    ready, _, _ = select.select(watched, [], [], 0.2)
    if master in ready:
        # Drain the client's screen output: an attached client paints, and an
        # undrained pty would block it on a long session.
        try:
            os.read(master, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                finish('pty read failed: %s' % error)
    if stdin_fd in ready:
        try:
            data = os.read(stdin_fd, 4096)
        except BlockingIOError:
            data = b''
        except OSError as error:
            finish('stdin read failed: %s' % error)
        if data:
            try:
                os.write(master, data)
            except OSError as error:
                finish('pty write failed: %s' % error)
        else:
            stdin_open = False
    if client.poll() is not None:
        finish('the tmux client exited (status %s) before the input was fully forwarded' % client.returncode)
    if not stdin_open:
        # EOF: the transport must still be intact, which is a fact about the
        # SESSION (the thing that carries input to the pane), not a guess.
        alive = subprocess.run(['tmux'] + server + ['has-session', '-t', session], capture_output=True)
        if alive.returncode != 0:
            finish('the tmux session ended before the input was fully forwarded')
        finish(None)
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
  const { verb, session, cell, cols, rows, socket } = args
  if (spawnSync('python3', ['-c', 'import pty, termios'], { stdio: 'ignore' }).status !== 0) {
    process.stderr.write('mouse-client: python3 with the pty/termios modules is required (no npm pty dependency is used)\n')
    process.exitCode = 1
    return
  }
  const server = socket === undefined ? [] : ['-L', socket]
  if (spawnSync('tmux', [...server, 'has-session', `-t=${session}`], { stdio: 'ignore' }).status !== 0) {
    process.stderr.write(`mouse-client: no tmux session named "${session}"\n`)
    process.exitCode = 1
    return
  }
  // The python owner is the ONLY supervisor: it bounds the start, watches the
  // established stream and settles its own client on every ending. This side
  // only feeds input once the owner reported `ready` and propagates its exit.
  const child = spawn('python3', ['-c', PTY_CLIENT, session, String(cols), String(rows), socket ?? ''], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  let ready = false
  let stdout = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
    if (!ready && stdout.includes('ready\n')) {
      ready = true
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
  child.on('error', (error) => {
    process.stderr.write(`mouse-client: ${error.message}\n`)
    process.exitCode = 1
  })
  child.on('close', (code) => {
    // 'close' (not 'exit'): the owner's stdio has fully flushed.
    if (code !== 0) process.exitCode = 1
  })
}

main()
