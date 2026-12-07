/**
 * Split-process business anchor: exact-Session approval policy writes across
 * two real PTY Clients and a cold Host restart.
 *
 * Evidence is the real Settings → Agent → Approval policy (this session) UI,
 * official durable `approval/policy` Session events, Host fixture knob
 * observations, exact Session A / Session B isolation, and a cold Host replay
 * (`ctx.agents.resume`) on the SAME isolated Profile.
 *
 * Native ACK-loss for Session policy remains NOT_VERIFIED here (no production
 * fault hook is added; lower-level L4/L5 owners retain that proof).
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

const SESSION_A = 'policy-session-a'
const SESSION_B = 'policy-session-b'

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const cwd = join(scene.workDir, 'policy-workspace')
  const home = join(scene.workDir, `${label}-home`)
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

function readWorkEvents(workloadRoot: string): Record<string, any>[] {
  const path = join(workloadRoot, 'events.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line) as Record<string, any>]
    } catch {
      return []
    }
  })
}

async function waitForWorkEvent(
  workloadRoot: string,
  predicate: (event: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const found = readWorkEvents(workloadRoot).find(predicate)
    if (found !== undefined) return found
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: timed out; tail=${JSON.stringify(readWorkEvents(workloadRoot).slice(-20))}`)
    }
    await sleep(50)
  }
}

function sessionKnobEvents(workloadRoot: string, sessionId: string): Record<string, any>[] {
  return readWorkEvents(workloadRoot).filter(
    event => event.kind === 'f8-knob-event' && event.sessionId === sessionId,
  )
}

async function waitForFrame(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: timed out; tail=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

async function selectDownUntil(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  limit = 16,
): Promise<string> {
  for (let step = 0; step < limit; step += 1) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    await client.press('Down')
    await waitForFrame(client, next => next !== frame || predicate(next), `${label} step ${String(step)}`, 2_000)
      .catch(() => {})
  }
  const finalFrame = await client.text()
  if (predicate(finalFrame)) return finalFrame
  throw new Error(`${label}: target was never selected; tail=${JSON.stringify(finalFrame.slice(-2000))}`)
}

async function exitSettingsWorkspace(client: SplitProcessClient, label: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const frame = await client.text()
    if (!/Settings ·/u.test(frame) && frame.includes('❯')) return
    await client.press('Escape')
    const settled = await waitForFrame(
      client,
      next => next !== frame || (!/Settings ·/u.test(next) && next.includes('❯')),
      `${label} Esc ${String(attempt)}`,
      2_000,
    ).catch(() => '')
    if (!/Settings ·/u.test(settled) && settled.includes('❯')) return
  }
  const finalFrame = await client.text()
  if (/Settings ·/u.test(finalFrame)) {
    throw new Error(`${label}: Settings workspace did not close`)
  }
}

async function openApprovalDetail(client: SplitProcessClient, label: string): Promise<string> {
  await exitSettingsWorkspace(client, `${label} before /settings`)
  await waitForFrame(client, frame => frame.includes('❯'), `${label} composer seat`, 60_000)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await client.press('Ctrl+U')
    await client.type('/settings')
    const echoed = await waitForFrame(client, frame => frame.includes('❯ /settings'), `${label} /settings echo`, 3_000)
      .then(() => true)
      .catch(() => false)
    if (!echoed) continue
    await client.press('Enter')
    const opened = await waitForFrame(client, frame => frame.includes('Settings · Categories'), `${label} Settings root`, 30_000)
      .then(() => true)
      .catch(() => false)
    if (opened) break
  }
  const settingsRoot = await waitForFrame(client, frame => frame.includes('Settings · Categories'), `${label} Settings root`)
  if (settingsRoot.includes('Actions') && settingsRoot.includes('Source')) {
    // /settings can reopen on the last Plugin detail page with the right pane
    // focused. Back to its category list, then move focus to the category rail
    // so the following Down keys own the rail selection.
    await client.press('Escape')
    await waitForFrame(client, frame => !frame.includes('Source') || !frame.includes('Description'),
      `${label} Settings detail back`, 10_000)
    await client.press('Tab')
    await waitForFrame(client, frame => frame.includes('Settings · Categories'), `${label} Settings rail focus`, 5_000)
  }
  // The root title can paint one frame before the category rail owns its
  // selected row. Prove the rail's positive selection before a Down can be
  // routed to the right pane.
  await waitForFrame(client, frame => frame.includes('Settings · Categories') && /^\s*> /mu.test(frame),
    `${label} Settings category rail`)
  // The Settings root may open on the last used category (Extensions is below
  // Agent). Normalize the visible category selection to the first entry before
  // walking Down; Down alone cannot reach an entry above the current one.
  // Home is a no-op when the rail is already at About (its first entry); it
  // moves an Extensions/last-used selection back above Agent. The following
  // Down loop then owns the visible selected-row witness.
  await client.press('Home')
  await selectDownUntil(client, frame => /^\s*> Agent\b/mu.test(frame), `${label} Agent category`)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Approval policy (this session)'), `${label} approval row`)
  await selectDownUntil(client, frame => /^.*> Approval policy \(this session\)/mu.test(frame), `${label} select approval row`)
  await client.press('Enter')
  return await waitForFrame(client, frame => frame.includes('Choose value'), `${label} approval choices`)
}

async function chooseApproval(client: SplitProcessClient, value: 'ask' | 'never', label: string): Promise<string> {
  const order: Array<'ask' | 'never'> = ['ask', 'never']
  for (let step = 0; step < 5; step += 1) {
    const frame = await client.text()
    const current = frame.match(/\b(ask|never)\b[^\n]*\[current\]/u)?.[1] as 'ask' | 'never' | undefined
    if (current === value) break
    const key = current === undefined || order.indexOf(value) > order.indexOf(current) ? 'Down' : 'Up'
    await client.press(key)
    await waitForFrame(client, next => next !== frame, `${label} move ${key}`, 2_000).catch(() => {})
  }
  await client.press('Enter')
  return await waitForFrame(
    client,
    frame => frame.includes('Verified') && frame.includes(`Effective: ${value}`),
    `${label} verified ${value}`,
  )
}

async function exitClientNormally(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  await exitSettingsWorkspace(client, `${label} before exit`)
  await waitForFrame(client, frame => frame.includes('❯'), `${label} composer before exit`, 60_000)
  await client.press('Ctrl+U')
  await client.submit('/exit')
  expect(await client.close()).toEqual({ code: 0, signal: null })
}

test('binds approval policy writes to the exact Session across Clients and a cold Host', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  const uiClients: SplitProcessClient[] = []
  try {
    // ── 1. Host #1 (session-policy) + verify official seeded A/B facts ──────
    const host1: SplitProcessHostHandle = await scene.startHost({ scenario: 'session-policy' })
    const host1Facts = (await scene.hostStatus(host1)).localHost
    expect(host1.workloadRoot).toBeTruthy()
    const workload1 = host1.workloadRoot!

    const seeded = await waitForWorkEvent(workload1, event => event.kind === 'f8-seeded', 'session-policy seeded')
    const sessions = (seeded.sessions ?? []) as Array<Record<string, any>>
    const factsA = sessions.find(entry => entry.sessionId === SESSION_A)
    const factsB = sessions.find(entry => entry.sessionId === SESSION_B)
    if (factsA === undefined || factsB === undefined) {
      throw new Error(`session-policy STOP: missing seeded facts for A/B: ${JSON.stringify(seeded)}`)
    }
    expect(factsA.approvalEffective).toBe('ask')
    expect(factsB.approvalEffective).toBe('never')
    expect(factsB.approvalOverride).toBe('never')
    expect(factsB.sandboxEffective).toBe('workspace-write')
    expect(factsB.sandboxOverride).toBe('workspace-write')
    expect(factsA.approvalEffective).not.toBe(factsB.approvalEffective)

    const host1Status = await scene.hostStatus(host1)
    expect(host1Status.services?.piTuiSessionPolicy).toBe(true)

    const idsAfterSeed = await scene.sessionIds()
    expect(idsAfterSeed).toContain(SESSION_A)
    expect(idsAfterSeed).toContain(SESSION_B)
    await scene.waitForSessionEvent(
      SESSION_B,
      0,
      event => event.type === 'approval/policy' && event.data?.policy === 'never',
      'Session B seeded approval/policy flushed',
    )
    await scene.waitForSessionEvent(
      SESSION_B,
      0,
      event => event.type === 'sandbox/mode' && event.data?.mode === 'workspace-write',
      'Session B seeded sandbox/mode flushed',
    )
    const eventsAStart = scene.sessionEvents(SESSION_A)?.length ?? 0
    const eventsBStart = scene.sessionEvents(SESSION_B)?.length ?? 0

    // ── 2. Two real PTY Clients on exact Session A ──────────────────────────
    const clientA = await scene.startClient({
      label: 'session-policy-a',
      ...clientDirectories(scene, 'session-policy-a'),
      sessionId: SESSION_A,
    })
    uiClients.push(clientA)
    const clientB = await scene.startClient({
      label: 'session-policy-b',
      ...clientDirectories(scene, 'session-policy-b'),
      sessionId: SESSION_A,
    })
    uiClients.push(clientB)
    expect(clientA.ready.sessionOpen).toBe(true)
    expect(clientA.ready.openSessionId).toBe(SESSION_A)
    expect(clientB.ready.sessionOpen).toBe(true)
    expect(clientB.ready.openSessionId).toBe(SESSION_A)
    expect(clientA.ready.businessPid).not.toBe(clientB.ready.businessPid)

    await openApprovalDetail(clientA, 'session-policy A initial')
    await waitForFrame(clientA, frame => frame.includes('Effective: ask'), 'A reads seeded effective ask')
    const expectedOverrideA = factsA.approvalOverride === null ? 'none' : String(factsA.approvalOverride)
    await waitForFrame(clientA, frame => frame.includes(`Session override: ${expectedOverrideA}`), 'A reads seeded override')

    // Client A writes standalone `approval: never`.
    const cutBeforeA = scene.sessionEvents(SESSION_A)?.length ?? 0
    const knobCutBeforeA = sessionKnobEvents(workload1, SESSION_A).length
    await chooseApproval(clientA, 'never', 'session-policy A write never')
    const eventNever = await scene.waitForSessionEvent(
      SESSION_A,
      cutBeforeA,
      event => event.type === 'approval/policy' && event.data?.policy === 'never',
      'durable approval/policy never on Session A',
    )
    expect(eventNever.data?.policy).toBe('never')
    await waitForWorkEvent(
      workload1,
      event => event.kind === 'f8-knob-event' && event.sessionId === SESSION_A
        && event.type === 'approval/policy' && event.value === 'never',
      'Host knob event never on Session A',
    )
    expect(sessionKnobEvents(workload1, SESSION_A).slice(knobCutBeforeA).some(e => e.type === 'sandbox/mode')).toBe(false)
    expect((scene.sessionEvents(SESSION_A) ?? []).slice(cutBeforeA).some(e => e.type === 'sandbox/mode')).toBe(false)
    expect((scene.sessionEvents(SESSION_B) ?? []).length).toBe(eventsBStart)
    expect(await scene.sessionIds()).toEqual(idsAfterSeed)

    // Client B opens the SAME Session A and reads A's committed `never`.
    await openApprovalDetail(clientB, 'session-policy B reads A write')
    await waitForFrame(clientB, frame => frame.includes('Effective: never'), 'B reads effective never')
    await waitForFrame(clientB, frame => frame.includes('Session override: never'), 'B reads override never')

    // ── 3. Client B writes `ask`; A refreshes; B transitions to Session B ───
    const cutBeforeB = scene.sessionEvents(SESSION_A)?.length ?? 0
    const knobCutBeforeB = sessionKnobEvents(workload1, SESSION_A).length
    await chooseApproval(clientB, 'ask', 'session-policy B write ask')
    const eventAsk = await scene.waitForSessionEvent(
      SESSION_A,
      cutBeforeB,
      event => event.type === 'approval/policy' && event.data?.policy === 'ask',
      'durable approval/policy ask on Session A after cut',
    )
    expect(eventAsk.data?.policy).toBe('ask')
    await waitForWorkEvent(
      workload1,
      event => event.kind === 'f8-knob-event' && event.sessionId === SESSION_A
        && event.type === 'approval/policy' && event.value === 'ask'
        && sessionKnobEvents(workload1, SESSION_A).slice(knobCutBeforeB).length >= 1,
      'Host knob event ask on Session A',
    )

    const approvalDeltaA = (scene.sessionEvents(SESSION_A) ?? [])
      .slice(eventsAStart)
      .filter(event => event.type === 'approval/policy')
      .map(event => event.data?.policy)
    expect(approvalDeltaA).toEqual(['never', 'ask'])
    expect((scene.sessionEvents(SESSION_A) ?? []).slice(eventsAStart).some(e => e.type === 'sandbox/mode')).toBe(false)
    expect((scene.sessionEvents(SESSION_B) ?? []).length).toBe(eventsBStart)

    // Client A refreshes in place and observes `ask`.
    await clientA.type('r')
    await waitForFrame(clientA, frame => frame.includes('Effective: ask'), 'A refresh reads ask')
    await waitForFrame(clientA, frame => frame.includes('Session override: ask'), 'A refresh reads override ask')

    // Transition Client B to exact Session B via `/resume` and prove Session B
    // still reads its own `never` override independently of Session A's `ask`.
    await exitSettingsWorkspace(clientB, 'session-policy B before /resume')
    await waitForFrame(clientB, frame => frame.includes('❯'), 'B composer before /resume', 60_000)
    await clientB.press('Ctrl+U')
    await clientB.submit(`/resume ${SESSION_B}`)
    const switchedToB = await clientB.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === SESSION_B,
      'Client B switched to exact Session B',
    )
    expect(switchedToB.openSessionId).toBe(SESSION_B)
    await waitForFrame(
      clientB,
      frame => frame.includes(`session  ${SESSION_B}`) && frame.includes('❯'),
      'Client B hydrated Session B surface',
    )

    await openApprovalDetail(clientB, 'session-policy B on Session B')
    await waitForFrame(clientB, frame => frame.includes('Effective: never'), 'Session B keeps effective never')
    await waitForFrame(clientB, frame => frame.includes('Session override: never'), 'Session B keeps override never')
    expect((scene.sessionEvents(SESSION_B) ?? []).length).toBe(eventsBStart)
    expect(await scene.sessionIds()).toEqual(idsAfterSeed)

    const eventsABeforeRestart = scene.sessionEvents(SESSION_A)?.length ?? 0

    // ── 4. Graceful exit + Cold Host #2 durable replay of Session A ─────────
    await exitClientNormally(clientB, 'session-policy-b')
    await exitClientNormally(clientA, 'session-policy-a')
    await scene.stopHost(host1)

    const host2 = await scene.startHost({ scenario: 'session-policy-replay' })
    const host2Facts = (await scene.hostStatus(host2)).localHost
    expect(host2Facts?.instanceId).not.toBe(host1Facts?.instanceId)
    expect(host2Facts?.hostPid).not.toBe(host1Facts?.hostPid)
    expect(host2Facts?.scopeId).toBe(scene.scope.scopeId)
    expect(host2Facts?.buildId).toBe(scene.scope.buildId)
    if (process.platform === 'darwin') {
      expect(host2Facts?.hostKernelIdentity?.uniqueId).not.toBe(host1Facts?.hostKernelIdentity?.uniqueId)
    } else {
      expect(host2Facts?.hostStarttime).not.toBe(host1Facts?.hostStarttime)
    }
    expect(host2.workloadRoot).toBeTruthy()
    expect(host2.workloadRoot).not.toBe(workload1)

    const replayed = await waitForWorkEvent(host2.workloadRoot!, event => event.kind === 'f8-replayed', 'session-policy replay')
    expect(replayed.sessionId).toBe(SESSION_A)
    expect(replayed.approvalEffective).toBe('ask')
    expect(replayed.approvalOverride).toBe('ask')
    expect(replayed.sandboxEffective).toBe(factsA.sandboxEffective)
    expect(replayed.sandboxOverride).toBe(factsA.sandboxOverride)

    const host2Status = await scene.hostStatus(host2)
    expect(host2Status.services?.piTuiSessionPolicy).toBe(true)
    expect(await scene.sessionIds()).toEqual(idsAfterSeed)
    expect((scene.sessionEvents(SESSION_A) ?? []).slice(eventsABeforeRestart).some(
      event => event.type === 'approval/policy' || event.type === 'sandbox/mode',
    )).toBe(false)

    await scene.stopHost(host2)
  } catch (error) {
    testError = error
    throw error
  } finally {
    const teardownErrors: Error[] = []
    for (const client of [...uiClients].reverse()) {
      if (client.closed) continue
      try {
        await exitSettingsWorkspace(client, `${client.label} teardown`)
        await client.press('Ctrl+U')
      } catch (error) {
        teardownErrors.push(asError(error))
      }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      teardownErrors.push(asError(cleanupError))
    }
    if (teardownErrors.length > 0) {
      if (testError !== undefined) {
        throw new AggregateError([testError, ...teardownErrors],
          'the session-policy business test failed and its Scene cleanup also failed')
      }
      throw new AggregateError(teardownErrors,
        'the session-policy business test passed but its Scene cleanup failed')
    }
  }
})
