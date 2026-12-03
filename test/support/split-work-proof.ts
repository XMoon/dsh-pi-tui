/**
 * The shared read-only reader for the existing JSONL work-proof files.
 *
 * The independent-daemon, managed-interruption and Host-default-environment
 * qualifications consume the SAME delivered workload proof format but own
 * different management transitions. This module owns only the proof-file
 * parsing and bounded wait; it keeps no state and performs no Host/CLI IO.
 *
 * A live read may see one incomplete final row (the fixture appends one JSON
 * line at a time); a settled read must not. Every complete row is validated,
 * never silently discarded.
 *
 * @module split-work-proof
 */

import { existsSync, readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

export interface WorkProofEvent {
  kind: string
  pid?: number
  sessionId?: string
  jobId?: string
  event?: string
  status?: string
  output?: string
  stdout?: string
  stderr?: string
  exitCode?: number
  [key: string]: unknown
}

/** Read every complete proof row; an absent file is simply empty. */
export function readWorkProof(
  path: string,
  label: string,
  options: { allowIncompleteTail?: boolean } = {},
): WorkProofEvent[] {
  if (!existsSync(path)) return []
  const rows = readFileSync(path, 'utf8').split('\n')
  const trailing = rows.pop() ?? ''
  const events: WorkProofEvent[] = []
  for (const [index, line] of rows.entries()) {
    if (line === '') continue
    try {
      events.push(JSON.parse(line) as WorkProofEvent)
    } catch {
      throw new Error(`${label}: malformed complete proof row ${String(index + 1)}: ${line.slice(0, 200)}`)
    }
  }
  if (trailing !== '') {
    try {
      events.push(JSON.parse(trailing) as WorkProofEvent)
    } catch {
      if (options.allowIncompleteTail !== true) throw new Error(`${label}: incomplete final proof row`)
    }
  }
  return events
}

/** Wait for the FIRST proof row matching the predicate. */
export async function waitForWorkProof(
  path: string,
  predicate: (event: WorkProofEvent) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<WorkProofEvent> {
  const started = Date.now()
  for (;;) {
    const events = readWorkProof(path, `${label} live proof`, { allowIncompleteTail: true })
    const event = events.find(predicate)
    if (event !== undefined) return event
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching proof event appeared within ${String(timeoutMs)}ms (${JSON.stringify(events.map(candidate => candidate.kind))})`)
    }
    await sleep(100)
  }
}

/** Wait for the FIRST proof row of one kind. */
export async function waitForWorkProofEvent(
  path: string,
  kind: string,
  label: string,
  timeoutMs = 120_000,
): Promise<WorkProofEvent> {
  return await waitForWorkProof(path, event => event.kind === kind, label, timeoutMs)
}
