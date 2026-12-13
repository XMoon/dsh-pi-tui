/**
 * Shared qualification primitives of the real native Process projects.
 *
 * These helpers are platform-neutral: operator-output parsing, the durable
 * Session turn/result readback, the managed-Host authentication wait and the
 * fixed `host-default-environment` foreground/raw-shell oracles. They own no
 * Scene, Host, manager reservation or cleanup; the Supervisor keeps every one
 * of those. The Linux systemd and macOS launchd projects are the only
 * consumers, and they keep their own platform IO in their project directory.
 *
 * Evidence level: real installed packed CLI/Client and Host processes, real
 * kernel identities and durable Session logs.
 */

import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect } from 'vitest'

import type {
  ProcessNativeWorkloadFacts,
  PublicDaemonLaunch,
  SessionEvent,
  SplitProcessScene,
} from './split-process-fixture.ts'

/** The actual file mode of one existing run-owned file. */
export function fileMode(path: string): number {
  return statSync(path).mode & 0o7777
}

/** Parse the stable `key=value` daemon status block. */
export function parseStatusFields(stdout: string): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const line of stdout.split('\n')) {
    const at = line.indexOf('=')
    if (at <= 0) continue
    const key = line.slice(0, at)
    if (key.includes(' ')) continue
    fields[key] = line.slice(at + 1)
  }
  return fields
}

/** Assert a successful daemon result and its expected stable fields. */
export function requireStatusFields(
  result: { exitCode: number; stdout: string; stderr: string },
  expected: Record<string, string>,
  label: string,
): Record<string, string> {
  if (result.exitCode !== 0) {
    throw new Error(`${label}: expected exit 0, saw ${String(result.exitCode)}: ${result.stderr.slice(-1200)}`)
  }
  const fields = parseStatusFields(result.stdout)
  for (const [key, value] of Object.entries(expected)) {
    if (fields[key] !== value) {
      throw new Error(`${label}: expected ${key}=${value}, saw ${String(fields[key])}\n${result.stdout}`)
    }
  }
  return fields
}

/** Wait for one painted substring on a real public surface. */
export async function waitForPaintedText(
  launch: PublicDaemonLaunch,
  needle: string,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const text = await launch.text().catch(() => '')
    if (text.includes(needle)) return text
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the surface never painted ${JSON.stringify(needle)} within ${String(timeoutMs)}ms; last=${JSON.stringify(text.slice(-1200))}`)
    }
    await sleep(75)
  }
}

/** The text content of one message/tool event. */
export function messageText(event: SessionEvent): string {
  const data = (event.data ?? {}) as Record<string, any>
  const content = data.content ?? data.message?.content
  if (!Array.isArray(content)) return ''
  return content.map((part: Record<string, any>) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('\n')
}

export function toolResultText(event: SessionEvent): string {
  return messageText(event)
}

/** The ONE committed tool call/result pair for the exact committed call id. */
export function findExactToolResult(events: SessionEvent[], callId: string): SessionEvent {
  const dataOf = (event: SessionEvent): Record<string, any> => (event.data ?? {}) as Record<string, any>
  const callIndexes = events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.type === 'tool/call' && String(dataOf(event).callId ?? '') === callId)
  if (callIndexes.length !== 1) {
    throw new Error(`expected exactly one tool/call ${callId}, found ${String(callIndexes.length)}`)
  }
  const call = callIndexes[0]!
  const results = events
    .map((event, index) => ({ event, index }))
    .filter(({ event, index }) => index > call.index
      && event.type === 'tool/result'
      && String(dataOf(event).message?.toolCallId ?? '') === callId)
  if (results.length !== 1) {
    throw new Error(`expected exactly one tool/result ${callId}, found ${String(results.length)}`)
  }
  return results[0]!.event
}

/** Wait until the manager-owned Host is authenticated Ready for the exact PID. */
export async function waitForManagedAuthentication(
  scene: SplitProcessScene,
  label: string,
  expectedPid?: number,
  timeoutMs = 120_000,
): Promise<Awaited<ReturnType<SplitProcessScene['verifyManagedService']>>> {
  const started = Date.now()
  for (;;) {
    const snapshot = await scene.verifyManagedService()
    const observation = snapshot.observation
    if (observation.state === 'managed-active'
      && observation.authenticatedHostReady === true
      && (expectedPid === undefined || observation.mainPid === expectedPid)) {
      return snapshot
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the managed Host did not become authenticated Ready within ${String(timeoutMs)}ms: ${JSON.stringify(observation)}`)
    }
    await sleep(200)
  }
}

export interface ExactTurn {
  events: SessionEvent[]
  start: number
  end: number
}

/** Wait for the ONE authored prompt and the turn/end that settles it. */
export async function waitForExactTurn(
  scene: SplitProcessScene,
  sessionId: string,
  prompt: string,
  label: string,
  timeoutMs = 180_000,
): Promise<ExactTurn> {
  const started = Date.now()
  for (;;) {
    const events = scene.sessionEvents(sessionId) ?? []
    const starts = events.flatMap((event, index) => (
      event.type === 'user/message' && messageText(event).includes(prompt) ? [index] : []
    ))
    if (starts.length > 1) throw new Error(`${label}: the prompt ${JSON.stringify(prompt)} was persisted ${String(starts.length)} times`)
    if (starts.length === 1) {
      const start = starts[0]!
      const end = events.findIndex((event, index) => index > start && event.type === 'turn/end')
      if (end >= 0) return { events, start, end }
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the exact turn did not settle within ${String(timeoutMs)}ms (events=${String(events.length)}, matches=${String(starts.length)})`)
    }
    await sleep(100)
  }
}

/**
 * The fixed foreground probe on a real public surface with a fresh Session.
 * The exact tool call/result for this Session is the authoritative effective
 * child environment, never the Client's own environment.
 */
export async function runForegroundProbe(
  scene: SplitProcessScene,
  launch: PublicDaemonLaunch,
  facts: ProcessNativeWorkloadFacts,
  label: string,
): Promise<{ sessionId: string; events: Array<Record<string, any>>; text: string }> {
  const seed = `pr1-seed-${facts.nonce!}-${label}`
  await launch.submit(seed)
  // A public launcher activates its Session eagerly at startup, so the correct
  // identity is the Session that received THIS seed, not a Session-count delta.
  const sessionId = await resolveSeedSession(scene, seed, `${label} activated Session`)
  await waitForExactTurn(scene, sessionId, seed, `${label} seed settlement`)
  await launch.submit('/yolo')
  await waitForPaintedText(launch, '[yolo]', `${label} full-access footer`)
  const prompt = `pr1-foreground-probe ${label}-${facts.nonce!}`
  await launch.submit(prompt)
  const turn = await waitForExactTurn(scene, sessionId, prompt, `${label} foreground settlement`)
  const result = findExactToolResult(turn.events, `pr1-foreground-${sessionId}`)
  expect((result.data as Record<string, any>)?.message?.isError, `${label}: the bash tool result is an error`).not.toBe(true)
  return { sessionId, events: turn.events as Array<Record<string, any>>, text: toolResultText(result) }
}

/** Resolve the ONE real Session that persisted this exact seed prompt. */
export async function resolveSeedSession(
  scene: SplitProcessScene,
  seed: string,
  label: string,
  timeoutMs = 180_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const matches = (await scene.sessionIds()).filter(sessionId => (scene.sessionEvents(sessionId) ?? [])
      .some(event => event.type === 'user/message' && messageText(event).includes(seed)))
    if (matches.length === 1) return matches[0]!
    if (matches.length > 1) throw new Error(`${label}: the seed prompt reached ${String(matches.length)} Sessions`)
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the seed prompt was not persisted within ${String(timeoutMs)}ms`)
    }
    await sleep(100)
  }
}

/** The real raw shell must execute only the explicit directory, with no Host. */
export function assertRawShellControl(facts: ProcessNativeWorkloadFacts, env: Record<string, string>, label: string): void {
  const result = spawnSync('/bin/sh', ['-c', facts.rawShellControl!], {
    cwd: facts.hostHome!,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  })
  expect(result.error, `${label}: the raw-shell control could not run`).toBeUndefined()
  expect(result.status, `${label}: the raw-shell control exited ${String(result.status)}: ${String(result.stderr).slice(-800)}`).toBe(0)
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  expect(text, `${label}: the raw shell could not execute the explicit program`).toContain(facts.markers!.explicitShadow!)
  expect(text, `${label}: the raw shell executed the default same-name program`).not.toContain('DEFAULT_SHADOWED')
  expect(text, `${label}: a default/shims program was discoverable before the Host started`).not.toContain('PR1_RAW_PRESENT=')
  for (const key of ['user', 'mise', 'cargo', 'pnpm', 'clientOnly'] as const) {
    expect(text, `${label}: the raw shell did not report ${facts.probeCommands![key]} absent`)
      .toContain(`PR1_ABSENT=${facts.probeCommands![key]}`)
  }
  expect(text, `${label}: the raw shell unexpectedly carried the managed DSH shell environment`).toContain('PR1_RAW_SHELL=unset')
}

/** The official foreground tool output contract for one Host environment. */
export function assertProbeOutput(
  text: string,
  facts: ProcessNativeWorkloadFacts,
  options: { augmented: boolean; label: string },
): void {
  expect(text, `${options.label}: the explicit same-name program did not win`).toContain(facts.markers!.explicitShadow!)
  expect(text, `${options.label}: the default same-name program executed`).not.toContain('DEFAULT_SHADOWED')
  expect(text, `${options.label}: the official DSH managed shell marker is missing`).toContain('PR1_SHELL=1')
  expect(text, `${options.label}: the sensitive test variable was not scrubbed`).toContain('PR1_SECRET=unset')
  expect(text, `${options.label}: a Client-only program was visible to the Host shell`).toContain('PR1_ABSENT=dsh-pr1-client-only-probe')
  for (const key of ['user', 'mise', 'cargo', 'pnpm'] as const) {
    if (options.augmented) {
      expect(text, `${options.label}: the augmented ${key} probe did not resolve`).toContain(facts.markers![key]!)
    } else {
      expect(text, `${options.label}: the ${key} probe resolved without augmentation`)
        .toContain(`PR1_ABSENT=${facts.probeCommands![key]}`)
    }
  }
  expect(text, `${options.label}: the synthetic sensitive value leaked into the tool output`).not.toContain(facts.sentinel!)
}
