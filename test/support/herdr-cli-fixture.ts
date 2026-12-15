/**
 * A REAL executable fake Herdr CLI for the H1 reporter tests.
 *
 * The fixture only owns the external-process contract of the test: it writes
 * one executable shell script into a test-owned temporary root, exposes the
 * Herdr environment that qualifies it, and parses the invocation log the script
 * appends. It deliberately knows nothing about `ProgramStatus`, the TuiApp or
 * any Agent semantic — the production reporter must do all of that work.
 *
 * Each script invocation appends one `start` line (its full argv) before the
 * configured delay and one `end` line when it exits. The ordered start/end
 * lines make concurrency observable: a reporter that spawns a second child
 * while the first is still running produces two `start` lines with no `end`
 * between them.
 *
 * @module @xmoon76/dsh-pi-tui/test/support/herdr-cli-fixture
 */

import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTestTempDir, testLifecycle } from './temp-lifecycle.ts'

/** One log line a fake invocation wrote. */
export interface HerdrCliEntry {
  readonly phase: 'start' | 'end'
  readonly pid: number
  /** The args after the script path (only on `start`). */
  readonly argv?: readonly string[]
  /** The script's exit code (only on `end`). */
  readonly code?: number
}

/** The fixture options one test controls. */
export interface HerdrCliFixtureOptions {
  /** The Pane id injected as `HERDR_PANE_ID` (defaults to a unique id). */
  readonly paneId?: string
  /** Delay of the FIRST invocation, in ms (default 0). */
  readonly firstDelayMs?: number
  /** Delay of every later invocation, in ms (default 0). */
  readonly delayMs?: number
  /** Delay of every `report-agent-session` invocation, in ms (default 0). */
  readonly sessionDelayMs?: number
  /** Exit code of `report-agent-session` ONLY (defaults to `exitCode`). */
  readonly sessionExitCode?: number
  /** Process exit code every invocation uses (default 0). */
  readonly exitCode?: number
  /** An explicit CLI path override (the `spawn ENOENT` negative control). */
  readonly binPath?: string
}

/** One parsed `report-agent-session` invocation (H2). */
export interface HerdrSessionInvocation {
  readonly sessionId: string
  /** The recovery command AFTER `--`, parsed strictly as one argv array. */
  readonly resumeArgv?: readonly string[]
}

export interface HerdrCliFixture {
  /** The executable the reporter must spawn. */
  readonly binPath: string
  /** The Pane id this fixture's environment declares. */
  readonly paneId: string
  /** The complete spawned environment: process env + Herdr + fake controls. */
  readonly env: NodeJS.ProcessEnv
  /** The marker log path. */
  readonly logPath: string
  /** Every complete log line, in write order. */
  entries(): HerdrCliEntry[]
  /** Every `start` entry (one per spawned child). */
  starts(): HerdrCliEntry[]
  /** Every `report-agent-session` invocation, with its recovery argv. */
  sessions(): HerdrSessionInvocation[]
  /** Wait until `predicate(entries)` holds. Bounded; never a busy sleep loop. */
  waitFor(predicate: (entries: readonly HerdrCliEntry[]) => boolean, label: string, deadlineMs?: number): Promise<void>
}

/** The fake CLI source: append the full argv, wait, then exit with the code.
 *
 * A POSIX shell script, not a Node script: the production reporter bounds one
 * invocation to 500 ms, and a cold `node` interpreter start under parallel
 * test load can exceed that before the fixture even writes its first line.
 * The observable contract (argv log, first/later/session delay, exit code) is
 * identical, with a ~5 ms interpreter start. The log is one tab-separated
 * record per line (`start\t<pid>\t<argv...>` / `end\t<pid>\t<code>`), so the
 * shell never has to quote JSON for arbitrary argv text.
 */
const FAKE_CLI_SOURCE = `#!/bin/sh
log="$HERDR_FAKE_LOG"
first="\${HERDR_FAKE_FIRST_DELAY_MS:-0}"
delay="\${HERDR_FAKE_DELAY_MS:-0}"
session_delay="\${HERDR_FAKE_SESSION_DELAY_MS:-0}"
session_code="\${HERDR_FAKE_SESSION_EXIT_CODE:-}"
if [ "$2" = "report-agent-session" ] && [ -n "$session_code" ]; then code="$session_code"; else code="\${HERDR_FAKE_EXIT_CODE:-0}"; fi
if [ "$2" = "report-agent-session" ]; then
  wait_ms="$session_delay"
else
  prior=$(wc -l < "$log" 2>/dev/null || echo 0)
  if [ "$prior" -eq 0 ]; then wait_ms="$first"; else wait_ms="$delay"; fi
fi
{
  printf 'start\t%s' "$$"
  for arg in "$@"; do printf '\t%s' "$arg"; done
  printf '\n'
} >> "$log"
if [ "$wait_ms" -gt 0 ]; then
  seconds=$(awk -v ms="$wait_ms" 'BEGIN{printf "%.3f", ms/1000}')
  sleep "$seconds"
fi
printf 'end\t%s\t%s\n' "$$" "$code" >> "$log"
exit "$code"
`

let sharedExecutablePath: string | undefined

/** One warmed executable per test process: the script is immutable and reads
 *  all behavior from the environment. A fresh script file pays cold validation
 *  on macOS and can exceed the reporter's 500 ms child bound before its first
 *  line runs. */
function sharedHerdrExecutable(): string {
  if (sharedExecutablePath === undefined) {
    const directory = createTestTempDir('dsh-pi-tui-fake-herdr-bin-')
    const executable = join(directory, 'fake-herdr')
    writeFileSync(executable, FAKE_CLI_SOURCE, { mode: 0o755 })
    chmodSync(executable, 0o755)
    process.once('exit', () => {
      try { rmSync(directory, { recursive: true, force: true }) } catch {}
    })
    sharedExecutablePath = executable
  }
  return sharedExecutablePath
}

/**
 * Create the fake CLI in the test's own temp root. The caller uses
 * `fixture.env` for `createHerdrReporter` and reads invocations through the
 * same fixture.
 */
export function createHerdrCliFixture(t: Parameters<typeof testLifecycle>[0], options: HerdrCliFixtureOptions = {}): HerdrCliFixture {
  const life = testLifecycle(t)
  const root = life.tempDir('herdr-cli-')
  const logPath = join(root, 'invocations.jsonl')
  writeFileSync(logPath, '', { mode: 0o600 })
  const scriptPath = sharedHerdrExecutable()
  const paneId = options.paneId ?? `pane-${String(process.pid)}-${Date.now().toString(36)}`
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERDR_ENV: '1',
    HERDR_PANE_ID: paneId,
    HERDR_BIN_PATH: options.binPath ?? scriptPath,
    HERDR_SOCKET_PATH: join(root, 'herdr.sock'),
    HERDR_FAKE_LOG: logPath,
    HERDR_FAKE_FIRST_DELAY_MS: String(options.firstDelayMs ?? 0),
    HERDR_FAKE_DELAY_MS: String(options.delayMs ?? 0),
    HERDR_FAKE_SESSION_DELAY_MS: String(options.sessionDelayMs ?? 0),
    HERDR_FAKE_SESSION_EXIT_CODE: String(options.sessionExitCode ?? ''),
    HERDR_FAKE_EXIT_CODE: String(options.exitCode ?? 0),
  }
  const entries = (): HerdrCliEntry[] => {
    if (!existsSync(logPath)) return []
    const lines = readFileSync(logPath, 'utf8').split('\n')
    lines.pop()
    const parsed: HerdrCliEntry[] = []
    for (const line of lines) {
      if (line === '') continue
      const fields = line.split('\t')
      const pid = Number(fields[1])
      if (!Number.isSafeInteger(pid)) continue
      if (fields[0] === 'start') parsed.push({ phase: 'start', pid, argv: fields.slice(2) })
      else if (fields[0] === 'end') {
        const code = Number(fields[2])
        if (Number.isSafeInteger(code)) parsed.push({ phase: 'end', pid, code })
      }
    }
    return parsed
  }
  // Teardown guard: a fake CLI child appends its `end` line just before it
  // exits, so removing the fixture root while a child is still writing can fail
  // with ENOTEMPTY. Disposers run BEFORE the temp-dir removal, so waiting here
  // keeps the two from racing (bounded: a child killed by the reporter's timeout
  // never writes its end line).
  life.defer(async () => {
    const deadline = Date.now() + 3_000
    let quietSince = Date.now()
    let lastLength = -1
    while (Date.now() < deadline) {
      const list = entries()
      if (list.length !== lastLength) {
        lastLength = list.length
        quietSince = Date.now()
      }
      const started = list.filter(entry => entry.phase === 'start')
      const ended = new Set(list.filter(entry => entry.phase === 'end').map(entry => entry.pid))
      const alive = started.some((entry) => {
        if (ended.has(entry.pid)) return false
        try {
          process.kill(entry.pid, 0)
          return true
        } catch {
          return false
        }
      })
      if (!alive && Date.now() - quietSince >= 50) return
      await new Promise<void>(resolve => setTimeout(resolve, 5))
    }
  })
  return {
    binPath: env.HERDR_BIN_PATH ?? '',
    paneId,
    env,
    logPath,
    entries,
    starts: () => entries().filter(entry => entry.phase === 'start'),
    sessions: () => entries()
      .filter(entry => entry.phase === 'start' && entry.argv?.[1] === 'report-agent-session')
      .map((entry) => {
        const argv = entry.argv ?? []
        const idIndex = argv.indexOf('--agent-session-id')
        const separator = argv.indexOf('--')
        if (idIndex < 0 || argv[idIndex + 1] === undefined) {
          throw new Error(`a report-agent-session invocation carried no --agent-session-id: ${JSON.stringify(argv)}`)
        }
        return {
          sessionId: argv[idIndex + 1],
          ...(separator < 0 ? {} : { resumeArgv: argv.slice(separator + 1) }),
        }
      }),
    async waitFor(predicate, label, deadlineMs = 10_000) {
      const deadline = Date.now() + deadlineMs
      for (;;) {
        if (predicate(entries())) return
        if (Date.now() > deadline) {
          throw new Error(`${label} did not occur within ${String(deadlineMs)}ms; the log is:\n${readFileSync(logPath, 'utf8')}`)
        }
        await new Promise<void>(resolve => setTimeout(resolve, 10))
      }
    },
  }
}
