/**
 * P4-B §5.5: one REAL systemd-managed Host stop with an in-flight turn.
 *
 * The delivered legacy held-work fixture (the same one P4-I uses) creates a
 * real Session and submits one unbounded turn inside the authenticated managed
 * Host. This case owns only the systemd transition: a real `daemon stop` must
 * end the manager unit and the original Host, abort the turn once, keep the
 * durable human occurrence and never replay or fabricate completion in the
 * successor Host. There is no second Client or PTY.
 *
 * Evidence level: real manager, real authenticated managed Host, the fixture's
 * real provider/tool path and the real durable Session log.
 */

import { existsSync } from 'node:fs'

import { expect, test } from 'vitest'

import { readWorkProof, waitForWorkProofEvent } from '../../../support/split-work-proof.ts'
import { createSplitProcessScene } from '../../../support/split-process-fixture.ts'
import { requireStatusFields } from '../../../support/split-native-process-qualification.ts'
import {
  kernelBirth,
  requireSystemdEnvironment,
  waitForKernelTerminal,
  waitForUnitState,
} from './qualification.ts'

const TEST_TITLE = 'interrupts real in-flight work through a managed systemd stop without replay'
const TEST_TIMEOUT_MS = 900_000

test(TEST_TITLE, async () => {
  const environment = requireSystemdEnvironment()
  const scene = await createSplitProcessScene({ native: 'systemd', workload: 'held-work' })
  let primary: unknown
  try {
    const workload = scene.nativeWorkload
    expect(workload, 'the Scene did not record its native held-work facts').toBeDefined()
    expect(workload!.mode).toBe('held-work')
    const proofPath = workload!.proofPath
    const markerPath = workload!.markerPath
    expect(proofPath, 'the held-work proof path is missing').toBeTypeOf('string')
    expect(markerPath, 'the held-work marker path is missing').toBeTypeOf('string')

    const reserved = await scene.reserveManagedService()
    const reservation = reserved.reservation
    const install = await scene.runProfileDaemon('install')
    expect(install.exitCode, `the managed install failed: ${install.stderr}`).toBe(0)
    const started = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
      compatibility: 'compatible',
    }, 'the managed held-work start')
    const hostPid = Number(started.pid)
    expect(Number.isInteger(hostPid) && hostPid > 0, 'the managed start published no Host PID').toBe(true)
    const hostBirth = kernelBirth(hostPid)
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'managed-active',
      mainPid: hostPid,
      authenticatedHostReady: true,
    })

    // ── the real turn is in flight inside the authenticated managed Host ────
    const turnStart = await waitForWorkProofEvent(proofPath!, 'turn-start', 'the fixture in-flight turn')
    expect(turnStart.pid, 'the fixture turn did not run inside the authenticated Host').toBe(hostPid)
    const sessionCreated = await waitForWorkProofEvent(proofPath!, 'session-created', 'the fixture Session')
    expect(sessionCreated.pid, 'the fixture Session did not run inside the authenticated Host').toBe(hostPid)
    const turnSubmitted = await waitForWorkProofEvent(proofPath!, 'turn-submitted', 'the fixture submitted turn')
    expect(turnSubmitted.pid, 'the fixture turn was submitted outside the authenticated Host').toBe(hostPid)
    expect(turnSubmitted.sessionId).toBe(sessionCreated.sessionId)
    const sessionId = String(sessionCreated.sessionId)
    expect(sessionId, 'the fixture Session id is missing').not.toBe('')

    const user = await scene.waitForSessionEvent(
      sessionId, 0,
      event => event.type === 'user/message'
        && (event.data as Record<string, any>)?.source?.kind === 'user',
      'the in-flight durable user message',
    )
    const userSeq = (user as Record<string, any>).seq
    expect(userSeq, 'the durable user message sequence').toBeTypeOf('number')
    const eventsBeforeStop = scene.sessionEvents(sessionId) ?? []
    const turn = eventsBeforeStop
      .filter(event => event.type === 'turn/start'
        && typeof (event as Record<string, any>).seq === 'number'
        && (event as Record<string, any>).seq < userSeq)
      .at(-1)
    expect(turn, 'the durable user message has no enclosing turn/start').toBeDefined()
    expect(eventsBeforeStop.some(event => event.type === 'assistant/message'),
      'the held turn already produced a final assistant message').toBe(false)

    // ── one real managed stop ends the unit and the original Host ───────────
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped' }, 'the managed in-flight stop')
    await waitForUnitState(environment, reservation.unitName,
      facts => facts.activeState === 'inactive' && facts.mainPid === 0, 'the in-flight stopped unit', 60_000)
    await waitForKernelTerminal(hostPid, hostBirth, 'the in-flight managed Host')
    const turnAborted = await waitForWorkProofEvent(proofPath!, 'turn-aborted', 'the Host-observed turn abort')
    expect(turnAborted.pid, 'the aborted turn did not belong to the stopped Host').toBe(hostPid)
    const eventsAfterStop = scene.sessionEvents(sessionId) ?? []
    expect(eventsAfterStop.filter(event => event.type === 'user/message'
      && (event.data as Record<string, any>)?.source?.kind === 'user'),
    'the interrupted turn must keep exactly one durable user message').toHaveLength(1)
    expect(eventsAfterStop.some(event => event.type === 'assistant/message'),
      'the interrupted turn settled into an assistant message').toBe(false)
    expect(existsSync(markerPath!), 'the fixture one-shot marker disappeared').toBe(true)

    // ── the successor must not replay or fabricate completion ───────────────
    const successor = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
      compatibility: 'compatible',
    }, 'the successor managed start')
    const successorPid = Number(successor.pid)
    expect(successor.instance).not.toBe(started.instance)
    expect(successorPid).not.toBe(hostPid)
    const successorBirth = kernelBirth(successorPid)
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'managed-active',
      mainPid: successorPid,
      authenticatedHostReady: true,
    })
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped' }, 'the successor managed stop')
    await waitForUnitState(environment, reservation.unitName,
      facts => facts.activeState === 'inactive' && facts.mainPid === 0, 'the successor stopped unit', 60_000)
    await waitForKernelTerminal(successorPid, successorBirth, 'the successor managed Host')

    // The settled cut: successor Host terminal, the proof file complete.
    const settledProof = readWorkProof(proofPath!, 'the managed held-work settled proof')
    expect(settledProof.filter(event => event.kind === 'session-created')).toHaveLength(1)
    expect(settledProof.filter(event => event.kind === 'turn-submitted')).toHaveLength(1)
    expect(settledProof.filter(event => event.kind === 'turn-start')).toHaveLength(1)
    expect(settledProof.filter(event => event.kind === 'turn-aborted')).toHaveLength(1)
    expect(settledProof.every(event => event.pid === hostPid),
      'a settled proof row belongs to a process other than the interrupted Host').toBe(true)
    const eventsAfterSuccessor = scene.sessionEvents(sessionId) ?? []
    expect(eventsAfterSuccessor.filter(event => event.type === 'user/message'
      && (event.data as Record<string, any>)?.source?.kind === 'user'),
    'the successor Host submitted a duplicate user message').toHaveLength(1)
    expect(eventsAfterSuccessor.some(event => event.type === 'assistant/message'),
      'the successor Host fabricated a successful completion').toBe(false)
    expect(eventsAfterSuccessor.some(event => event.type === 'turn/end'
      && (event.data as Record<string, any>)?.reason?.kind === 'completed'),
    'the successor Host fabricated a completed turn').toBe(false)

    const uninstalled = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      unit: 'none',
      'unit-state': 'not-found',
      'unit-file-state': 'not-found',
      host: 'unknown',
      manager: 'unmanaged',
      compatibility: 'unknown',
    }, 'the closing managed uninstall')
    expect(uninstalled.pid).toBeUndefined()
    expect((await scene.verifyManagedService()).observation).toMatchObject({ state: 'removed', file: 'absent' })
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'the managed in-flight case failed and Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
}, TEST_TIMEOUT_MS)
