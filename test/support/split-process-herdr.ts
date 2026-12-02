/**
 * The controlled Herdr CLI log of ONE Split-process Pane.
 *
 * The Supervisor creates the executable and its empty log for a Herdr-enabled
 * Host or Client; the real Client-local reporter spawns that executable and the
 * script appends the real `PPID` plus complete argv. This module only observes
 * those facts: it never writes a log line, never infers a dispatch from a timer
 * and never treats the mere existence of the file as a report.
 *
 * The parser is strict at a terminal check (a final partial line is a torn
 * append) and tolerant during a bounded poll (the append may still be in
 * flight). Every invocation must belong to the declared Pane/source/agent and
 * carry a signed-safe `--seq` that strictly increases per source process.
 *
 * @module split-process-herdr
 */

import { existsSync, readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

import { readOfficialClientRecords } from './split-process-client.ts'

/** The controlled CLI facts one Pane owner received from the Supervisor. */
export interface HerdrPaneFixtureFacts {
  readonly paneId: string
  readonly binPath: string
  readonly socketPath: string
  readonly logPath: string
}

/** One complete invocation the controlled executable appended. */
export interface HerdrInvocation {
  readonly ppid: number
  readonly argv: readonly string[]
}

export type HerdrCommandKind = 'state' | 'session' | 'release'
export type HerdrAgentState = 'idle' | 'working' | 'blocked'
export type HerdrPaneState = HerdrAgentState | 'release'

export interface HerdrSessionReport {
  readonly sessionId: string
  readonly resumeArgv: readonly string[] | undefined
  readonly seq: number
  readonly ppid: number
}

/**
 * Parse every COMPLETE line of one controlled Herdr log.
 *
 * @param logPath - the Supervisor-owned log path.
 * @param options.allowIncompleteTail - tolerate one torn append while polling.
 */
export function readHerdrInvocations(
  logPath: string,
  options: { allowIncompleteTail?: boolean } = {},
): HerdrInvocation[] {
  if (!existsSync(logPath)) return []
  const raw = readFileSync(logPath, 'utf8')
  if (raw === '') return []
  const lines = raw.split('\n')
  const tail = lines.pop()
  if (tail !== undefined && tail !== '') {
    if (options.allowIncompleteTail !== true) {
      throw new Error(`the Herdr log ended with a partial invocation: ${JSON.stringify(tail)}`)
    }
  }
  return lines.filter(line => line !== '').map(line => {
    const fields = line.split('\t')
    const ppid = Number(fields[0])
    const argv = fields.slice(1)
    if (fields[0] === '' || !Number.isInteger(ppid) || ppid <= 0 || argv.length === 0) {
      throw new Error(`the Herdr log carried a malformed invocation: ${JSON.stringify(line)}`)
    }
    return { ppid, argv }
  })
}

/** The value after one flag, or undefined. */
export function herdrArgAfter(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  return index < 0 ? undefined : argv[index + 1]
}

/** Classify one invocation by its real subcommand (never by its position). */
export function herdrCommandKind(argv: readonly string[]): HerdrCommandKind {
  if (argv[0] !== 'pane') throw new Error(`unexpected Herdr subcommand ${JSON.stringify(argv)}`)
  if (argv[1] === 'report-agent') return 'state'
  if (argv[1] === 'report-agent-session') return 'session'
  if (argv[1] === 'release-agent') return 'release'
  throw new Error(`unexpected Herdr subcommand ${JSON.stringify(argv)}`)
}

/** The `--state` of one `report-agent` invocation. */
export function herdrStateOf(argv: readonly string[]): HerdrAgentState {
  if (herdrCommandKind(argv) !== 'state') throw new Error(`not a state invocation: ${JSON.stringify(argv)}`)
  const state = herdrArgAfter(argv, '--state')
  if (state !== 'idle' && state !== 'working' && state !== 'blocked') {
    throw new Error(`the Herdr state invocation carried no known --state: ${JSON.stringify(argv)}`)
  }
  return state
}

/** The safe-integer `--seq` of one invocation. */
export function herdrSeqOf(argv: readonly string[]): number {
  const raw = herdrArgAfter(argv, '--seq')
  const seq = raw === undefined ? Number.NaN : Number(raw)
  if (!Number.isSafeInteger(seq) || seq <= 0) {
    throw new Error(`the Herdr invocation carried no safe integer --seq: ${JSON.stringify(argv)}`)
  }
  return seq
}

/** The ordered state/release vocabulary of one invocation log. */
export function herdrPaneStates(invocations: readonly HerdrInvocation[]): HerdrPaneState[] {
  const states: HerdrPaneState[] = []
  for (const { argv } of invocations) {
    const kind = herdrCommandKind(argv)
    if (kind === 'state') states.push(herdrStateOf(argv))
    else if (kind === 'release') states.push('release')
  }
  return states
}

/** The ordered command kinds of one invocation log (session reports included). */
export function herdrCommandKinds(invocations: readonly HerdrInvocation[]): HerdrCommandKind[] {
  return invocations.map(({ argv }) => herdrCommandKind(argv))
}

/** Every real Session report with its strict daemon resume argv. */
export function herdrSessionReports(invocations: readonly HerdrInvocation[]): HerdrSessionReport[] {
  const reports: HerdrSessionReport[] = []
  for (const { ppid, argv } of invocations) {
    if (herdrCommandKind(argv) !== 'session') continue
    const sessionId = herdrArgAfter(argv, '--agent-session-id')
    if (sessionId === undefined || sessionId === '') {
      throw new Error(`the Herdr Session report carried no --agent-session-id: ${JSON.stringify(argv)}`)
    }
    const separator = argv.indexOf('--')
    reports.push({
      sessionId,
      resumeArgv: separator < 0 ? undefined : argv.slice(separator + 1),
      seq: herdrSeqOf(argv),
      ppid,
    })
  }
  return reports
}

/** The `--seq` of the last ordered withdrawal, or undefined. */
export function herdrLastReleaseSeq(invocations: readonly HerdrInvocation[]): number | undefined {
  let seq: number | undefined
  for (const { argv } of invocations) {
    if (herdrCommandKind(argv) === 'release') seq = herdrSeqOf(argv)
  }
  return seq
}

/**
 * The ordered state/release vocabulary dispatched AFTER one sequence.
 *
 * A command a killed/lost process already dispatched before the withdrawal may
 * still settle with a LOWER sequence, so it is not a stale post-withdrawal fact.
 */
export function herdrPaneStatesAfter(
  invocations: readonly HerdrInvocation[],
  afterSeq: number,
): HerdrPaneState[] {
  const states: HerdrPaneState[] = []
  for (const { argv } of invocations) {
    const kind = herdrCommandKind(argv)
    if (kind === 'session') continue
    if (herdrSeqOf(argv) <= afterSeq) continue
    states.push(kind === 'release' ? 'release' : herdrStateOf(argv))
  }
  return states
}

/** The first working-state seq after one sequence, or undefined. */
export function herdrFirstWorkingSeqAfter(
  invocations: readonly HerdrInvocation[],
  afterSeq: number,
): number | undefined {
  for (const { argv } of invocations) {
    if (herdrCommandKind(argv) !== 'state' || herdrStateOf(argv) !== 'working') continue
    const seq = herdrSeqOf(argv)
    if (seq > afterSeq) return seq
  }
  return undefined
}

/** The first release-state seq at or after one invocation index. */
export function herdrFirstReleaseSeqAfter(
  invocations: readonly HerdrInvocation[],
  afterIndex: number,
): number | undefined {
  for (const invocation of invocations.slice(afterIndex)) {
    if (herdrCommandKind(invocation.argv) === 'release') return herdrSeqOf(invocation.argv)
  }
  return undefined
}

/** Every Session report dispatched AFTER one sequence. */
export function herdrSessionReportsAfter(
  invocations: readonly HerdrInvocation[],
  afterSeq: number,
): HerdrSessionReport[] {
  return herdrSessionReports(invocations).filter(report => report.seq > afterSeq)
}

/** The exact daemon resume argv Herdr may persist for one canonical Session. */
export function herdrDaemonResumeArgv(profile: string, sessionId: string): readonly string[] {
  return ['env', 'DSH_PI_TUI_BACKEND=daemon', 'dsh', '--profile', profile, '--session', sessionId]
}

/**
 * Assert every invocation belongs to the declared Pane owner.
 *
 * `ppid` is the real business PID the Supervisor observed for that Client; a
 * Pane command spawned by another process (a Host, a sibling Client, a stale
 * reporter) fails here. `seq` strictly increases because the reporter owns one
 * monotone sequence per process.
 */
export function assertHerdrPaneOwnership(
  invocations: readonly HerdrInvocation[],
  expected: { paneId: string; ppid: number },
): void {
  let lastSeq = 0
  for (const invocation of invocations) {
    const { ppid, argv } = invocation
    herdrCommandKind(argv)
    if (argv[2] !== expected.paneId) {
      throw new Error(`the Pane ${JSON.stringify(expected.paneId)} log received ${JSON.stringify(argv)}`)
    }
    if (argv[3] !== '--source' || argv[4] !== 'dsh-pi-tui'
      || argv[5] !== '--agent' || argv[6] !== 'dsh-pi-tui') {
      throw new Error(`the Herdr invocation carried the wrong source/agent: ${JSON.stringify(argv)}`)
    }
    if (ppid !== expected.ppid) {
      throw new Error(`the Herdr invocation was spawned by PID ${String(ppid)}, not this Client ${String(expected.ppid)}`)
    }
    const seq = herdrSeqOf(argv)
    if (seq <= lastSeq) {
      throw new Error(`the Herdr --seq did not strictly increase (${String(lastSeq)} -> ${String(seq)})`)
    }
    lastSeq = seq
  }
}

/** One bounded observer over a controlled Herdr log. */
export interface HerdrPaneObserver {
  /** The complete invocations right now (a torn append stays unobserved). */
  invocations(): HerdrInvocation[]
  /** Poll until the predicate holds over the complete invocations. */
  waitFor(
    predicate: (invocations: HerdrInvocation[]) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<HerdrInvocation[]>
  /** Poll until the ordered pane-state list contains `sequence` as a subsequence. */
  waitForStates(sequence: readonly HerdrPaneState[], label: string, timeoutMs?: number): Promise<HerdrInvocation[]>
  /** The real Host/Client must never spawn a Pane command: the log stays empty. */
  assertEmpty(label: string): void
  /** Assert ownership of the complete log against the declared Pane owner. */
  assertOwnership(expected: { paneId: string; ppid: number }): void
}

/**
 * Bind one controlled Herdr log to a bounded observer.
 */
export function observeHerdrPane(fixture: HerdrPaneFixtureFacts): HerdrPaneObserver {
  const read = (): HerdrInvocation[] => readHerdrInvocations(fixture.logPath, { allowIncompleteTail: true })
  const waitFor = async (
    predicate: (invocations: HerdrInvocation[]) => boolean,
    label: string,
    timeoutMs = 120_000,
  ): Promise<HerdrInvocation[]> => {
    const started = Date.now()
    for (;;) {
      const invocations = read()
      if (predicate(invocations)) return invocations
      if (Date.now() - started >= timeoutMs) {
        const complete = readHerdrInvocations(fixture.logPath)
        throw new Error(`${label}: the Herdr Pane ${fixture.paneId} never reached the expected state within ${String(timeoutMs)}ms; log=${JSON.stringify(complete)}`)
      }
      await sleep(50)
    }
  }
  return {
    invocations: read,
    waitFor,
    async waitForStates(sequence, label, timeoutMs = 120_000) {
      return await waitFor(invocations => {
        const observed = herdrPaneStates(invocations)
        let cursor = 0
        for (const state of observed) {
          if (state === sequence[cursor]) cursor += 1
          if (cursor === sequence.length) return true
        }
        return false
      }, label, timeoutMs)
    },
    assertEmpty(label) {
      const invocations = readHerdrInvocations(fixture.logPath)
      if (invocations.length > 0) {
        throw new Error(`${label}: the controlled Herdr owner spawned a Pane command: ${JSON.stringify(invocations)}`)
      }
    },
    assertOwnership(expected) {
      assertHerdrPaneOwnership(readHerdrInvocations(fixture.logPath), expected)
    },
  }
}

/** Every COMPLETE official Client record (one torn append is still in flight). */
export function readClientRecords(client: { recordFile: string; label: string }): Record<string, any>[] {
  return readOfficialClientRecords(client.recordFile, client.label, { allowIncompleteTail: true })
}

/** The official Client record count at one action cut. */
export function clientRecordCount(client: { recordFile: string; label: string }): number {
  return readClientRecords(client).length
}

/** Wait for one fresh official Client record after an explicit cut. */
export async function waitForClientRecordAfter(
  client: { recordFile: string; label: string },
  afterIndex: number,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const record = readClientRecords(client).slice(afterIndex).find(predicate)
    if (record !== undefined) return record
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no fresh official record after ${String(timeoutMs)}ms`)
    }
    await sleep(25)
  }
}
