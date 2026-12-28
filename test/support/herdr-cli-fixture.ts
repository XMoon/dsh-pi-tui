/**
 * A REAL executable fake Herdr CLI for the H1 reporter tests.
 *
 * The fixture only owns the external-process contract of the test: it writes
 * one executable Node script into a test-owned temporary root, exposes the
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

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { testLifecycle } from './temp-lifecycle.ts'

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

/** The fake CLI source: append the full argv, wait, then exit with the code. */
const FAKE_CLI_SOURCE = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'

if (process.env.HERDR_FAKE_WARM === '1') process.exit(0)

const log = process.env.HERDR_FAKE_LOG
const argv = process.argv.slice(2)
let prior = 0
try {
  prior = readFileSync(log, 'utf8').split('\\n').filter(line => line !== '').length
} catch {
  prior = 0
}
const first = Number(process.env.HERDR_FAKE_FIRST_DELAY_MS ?? '0')
const delay = Number(process.env.HERDR_FAKE_DELAY_MS ?? '0')
const sessionDelay = Number(process.env.HERDR_FAKE_SESSION_DELAY_MS ?? '0')
const sessionCode = process.env.HERDR_FAKE_SESSION_EXIT_CODE ?? ''
const code = argv[1] === 'report-agent-session' && sessionCode !== ''
  ? Number(sessionCode)
  : Number(process.env.HERDR_FAKE_EXIT_CODE ?? '0')
const wait = argv[1] === 'report-agent-session' ? sessionDelay : (prior === 0 ? first : delay)
appendFileSync(log, JSON.stringify({ phase: 'start', pid: process.pid, argv }) + '\\n')
setTimeout(() => {
  appendFileSync(log, JSON.stringify({ phase: 'end', pid: process.pid, code }) + '\\n')
  process.exit(code)
}, wait)
`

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
  const scriptPath = join(root, 'fake-herdr.mjs')
  writeFileSync(scriptPath, FAKE_CLI_SOURCE, { mode: 0o755 })
  chmodSync(scriptPath, 0o755)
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
  // A newly written executable can pay a one-time host launch scan (about
  // 200-300 ms on macOS) before its first run. The production reporter bounds
  // every child to 500 ms, so warm this fixture's executable outside the
  // observable invocation log; each test then measures only its scripted delay.
  if (options.binPath === undefined) {
    execFileSync(scriptPath, [], {
      env: { ...env, HERDR_FAKE_WARM: '1' },
      stdio: 'ignore',
    })
  }
  const entries = (): HerdrCliEntry[] => {
    if (!existsSync(logPath)) return []
    const lines = readFileSync(logPath, 'utf8').split('\n')
    const parsed: HerdrCliEntry[] = []
    for (const line of lines) {
      if (line === '') continue
      try {
        parsed.push(JSON.parse(line) as HerdrCliEntry)
      } catch {
        // The last line can be mid-append; it is not observable evidence yet.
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
    const deadline = Date.now() + 1_000
    const allSettled = (): boolean => {
      const started = new Set(entries().filter(entry => entry.phase === 'start').map(entry => entry.pid))
      const ended = new Set(entries().filter(entry => entry.phase === 'end').map(entry => entry.pid))
      return [...started].every(pid => ended.has(pid))
    }
    while (!allSettled() && Date.now() < deadline) {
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
