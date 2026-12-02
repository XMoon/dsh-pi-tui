/**
 * Split-process business anchor: the Client-local Herdr Pane state.
 *
 * The real Split Client spawns the controlled Herdr executable for its OWN
 * Pane; the Host receives a complete (deliberately different) Herdr
 * environment and must never spawn one. A held Host Turn is reported working
 * through a real carrier loss, and real Pane ownership survives a sibling
 * Client's exit and a real Host Question.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  clientRecordCount,
  herdrFirstReleaseSeqAfter,
  herdrFirstWorkingSeqAfter,
  herdrPaneStates,
  herdrPaneStatesAfter,
  herdrSessionReports,
  herdrSessionReportsAfter,
  observeHerdrPane,
  readHerdrInvocations,
  waitForClientRecordAfter,
} from '../../../support/split-process-herdr.ts'
import {
  clearComposer,
  makeProjectRoot,
  waitForFrame,
} from '../../../support/split-process-skills-ui.ts'

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  readC1WorkEvents(root: string): WorkEvent[]
  waitForC1WorkEvent(
    root: string,
    predicate: (event: WorkEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<WorkEvent>
}

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = makeProjectRoot(join(root, 'cwd'))
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { home, cwd }
}

function holdPath(host: SplitProcessHostHandle): string {
  expect(host.holdReleasePath, 'the Host has no registered hold barrier').toBeTypeOf('string')
  return host.holdReleasePath!
}

async function disposeScene(scene: SplitProcessScene, primary: unknown, label: string): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], `${label}: test failure and Scene cleanup failure`)
    }
    throw cleanupError
  }
}

async function startHeldTurn(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  client: SplitProcessClient,
  prompt: string,
): Promise<{ sessionId: string; turn: number }> {
  const before = new Set(await scene.sessionIds())
  await client.submit(prompt)
  const sessionId = await scene.waitForNewSessionId(before, `${client.label}: new Session`)
  await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
    event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
    `${client.label}: held Turn`)
  const start = await scene.waitForSessionEvent(sessionId, 0,
    event => event.type === 'turn/start', `${client.label}: turn/start`)
  const turn = start.data?.turn
  expect(turn, `${client.label}: turn/start has no numeric identity`).toBeTypeOf('number')
  return { sessionId, turn: turn as number }
}

test.skipIf(process.platform !== 'linux')('reports the held Host Turn through carrier loss and isolates sibling Herdr panes', async () => {
  const scene = await createSplitProcessScene()
  let primaryError: unknown
  try {
    const host = await scene.startHost({ scenario: 'long-turn', herdr: true })
    expect(host.herdr, 'the Host has no controlled Herdr fixture').not.toBeNull()
    const hostObserver = observeHerdrPane(host.herdr!)
    const hostPid = host.ready.localHost?.hostPid
    const hostInstanceId = host.ready.localHost?.instanceId

    const clientA = await scene.startClient({
      label: 'herdr-surface-a',
      ...clientDirectories(scene, 'herdr-surface-a'),
      herdr: true,
    })
    expect(clientA.herdr, 'Client A has no controlled Herdr fixture').not.toBeNull()
    const paneA = observeHerdrPane(clientA.herdr!)
    expect(clientA.ready.sessionOpen).toBe(false)

    const prompt = 'herdr surface held prompt'
    const { sessionId, turn } = await startHeldTurn(scene, host, clientA, prompt)
    await paneA.waitForStates(['working'], 'herdr A working')
    expect(herdrPaneStates(paneA.invocations()).at(-1), 'the held Turn is not the latest working state').toBe('working')
    hostObserver.assertEmpty('the Split Host')

    // Real carrier loss with the Host paused: the Client's own transport drops,
    // an ordered release withdraws the Pane while the Turn is still held, and
    // no fabricated idle/session report may fill the loss window.
    const aBefore = await clientA.waitForSurfaceStatus(record =>
      record.transport === 'connected' && typeof record.generationId === 'number'
      && record.sessionOpen === true && record.openSessionId === sessionId,
    'herdr A live status')
    const recordCut = clientRecordCount(clientA)
    const releaseBefore = herdrPaneStates(paneA.invocations()).filter(state => state === 'release').length
    const lossCut = paneA.invocations().length
    let lossReleaseSeq: number | undefined
    try {
      await scene.holdHerdrHostForCarrierGap(host)
      await clientA.signal('SIGUSR1')
      await waitForClientRecordAfter(clientA, recordCut,
        record => record.m4b2s === 'qualification' && record.op === 'drop-websocket',
        'herdr A qualification mux drop')
      await waitForClientRecordAfter(clientA, recordCut,
        record => record.m4b2s === 'surface-status' && record.transport !== 'connected'
          && record.generationId === undefined,
        'herdr A lost generation')
      await paneA.waitFor(invocations =>
        herdrPaneStates(invocations).filter(state => state === 'release').length > releaseBefore,
      'herdr A ordered release inside the hold window', 60_000)
      const lossInvocations = paneA.invocations()
      lossReleaseSeq = herdrFirstReleaseSeqAfter(lossInvocations, lossCut)
      expect(lossReleaseSeq, 'the ordered release is absent').toBeTypeOf('number')
      expect(herdrPaneStatesAfter(lossInvocations, lossReleaseSeq!)
        .filter(state => state !== 'release'),
      'the loss window fabricated a Pane state after the release').toHaveLength(0)
      expect(herdrSessionReportsAfter(lossInvocations, lossReleaseSeq!),
        'the loss window fabricated a Session report after the release').toHaveLength(0)
      expect(existsSync(holdPath(host)), 'the carrier hold released the held Turn').toBe(false)
      expect((scene.sessionEvents(sessionId) ?? []).some(event => event.type === 'turn/end'),
        'the carrier hold settled the held Turn').toBe(false)
    } finally {
      await scene.releaseHerdrHostCarrierGap(host)
    }

    const rolled = await waitForClientRecordAfter(clientA, recordCut,
      record => record.m4b2s === 'surface-status' && record.transport === 'connected'
        && typeof record.generationId === 'number' && record.generationId !== aBefore.generationId
        && record.sessionOpen === true && record.openSessionId === sessionId
        && record.surfaceMounted === true,
      'herdr A requalified generation')
    expect(rolled.pid, 'the rollover changed the business PID').toBe(aBefore.pid)
    expect(rolled.surfaceRevision, 'the rollover changed the surface revision').toBe(aBefore.surfaceRevision)
    expect(rolled.host?.hostPid, 'the rollover changed the Host PID').toBe(aBefore.host?.hostPid)
    expect(rolled.host?.instanceId, 'the rollover changed the Host instance').toBe(aBefore.host?.instanceId)
    await paneA.waitForStates(['working', 'release', 'working'], 'herdr A requalified working after the release')
    {
      const requalifiedWorkingSeq = herdrFirstWorkingSeqAfter(paneA.invocations(), lossReleaseSeq!)
      expect(requalifiedWorkingSeq, 'the new generation did not re-register the still-current working state').toBeTypeOf('number')
      const states = herdrPaneStatesAfter(paneA.invocations(), lossReleaseSeq!)
      const workingAt = states.indexOf('working')
      expect(workingAt, 'the requalified working state is absent').toBeGreaterThanOrEqual(0)
      expect(states.slice(0, workingAt).filter(state => state !== 'release'),
        'the requalification fabricated a Pane state before working').toHaveLength(0)
      expect(herdrSessionReportsAfter(paneA.invocations(), lossReleaseSeq!)
        .filter(report => report.seq < requalifiedWorkingSeq!),
      'the requalification reported a Session before the working state').toHaveLength(0)
    }
    expect(existsSync(holdPath(host)), 'the requalification released the held Turn').toBe(false)

    // A second real Pane on the SAME held Session starts from the Host's
    // opening running truth; the first Pane must stay working.
    const clientB = await scene.startClient({
      label: 'herdr-surface-b',
      ...clientDirectories(scene, 'herdr-surface-b'),
      sessionId,
      herdr: true,
    })
    expect(clientB.herdr, 'Client B has no controlled Herdr fixture').not.toBeNull()
    const paneB = observeHerdrPane(clientB.herdr!)
    expect(clientB.ready.openSessionId, 'the sibling Pane attached another Session').toBe(sessionId)
    await paneB.waitForStates(['working'], 'herdr B opening working')
    await paneA.waitFor(invocations => herdrPaneStates(invocations).at(-1) === 'working',
      'herdr A still working after the sibling opened')
    expect(clientA.ready.businessPid, 'the two Panes share one business PID').not.toBe(clientB.ready.businessPid)

    // The sibling exit withdraws ONLY its own Pane: the Host Turn and the
    // first Pane stay untouched while it is still held.
    const aReleasesBeforeBExit = herdrPaneStates(paneA.invocations()).filter(state => state === 'release').length
    const bReleasesBeforeExit = herdrPaneStates(paneB.invocations()).filter(state => state === 'release').length
    await clearComposer(clientB, { label: 'herdr surface B before exit' })
    await clientB.exitGracefully()
    await paneB.waitFor(invocations =>
      herdrPaneStates(invocations).filter(state => state === 'release').length === bReleasesBeforeExit + 1,
    'herdr B own exit release', 60_000)
    expect(herdrPaneStates(paneA.invocations()).filter(state => state === 'release').length,
      'the sibling exit withdrew the first Pane').toBe(aReleasesBeforeBExit)
    await paneA.waitFor(invocations => herdrPaneStates(invocations).at(-1) === 'working',
      'herdr A still working after the sibling exit')
    expect(existsSync(holdPath(host)), 'the sibling exit released the held Turn').toBe(false)
    expect((scene.sessionEvents(sessionId) ?? []).some(event => event.type === 'turn/end'),
      'the sibling exit settled the held Turn').toBe(false)

    // Release the one held Turn: the surviving Pane observes the real idle
    // only AFTER its requalified working and the exact Turn completion.
    expect(herdrPaneStates(paneA.invocations()).at(-1), 'the Pane is not current working before the release')
      .toBe('working')
    const idleCut = paneA.invocations().length
    writeFileSync(holdPath(host), 'release\n', { mode: 0o600, flag: 'wx' })
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'long-turn-released' && event.sessionId === sessionId,
      'herdr surface Turn released')
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'turn/end' && event.data?.turn === turn && event.data?.reason?.kind === 'completed',
      'herdr surface Turn completed')
    await paneA.waitFor(invocations => herdrPaneStates(invocations.slice(idleCut)).includes('idle'),
      'herdr A idle after the completed Turn', 120_000)
    {
      const suffix = herdrPaneStates(paneA.invocations().slice(idleCut)).filter(state => state !== 'release')
      expect(suffix[0], 'the idle did not follow the release cut').toBe('idle')
    }

    await clearComposer(clientA, { label: 'herdr surface A before exit' })
    await clientA.exitGracefully()
    await paneA.waitFor(invocations =>
      herdrPaneStates(invocations).filter(state => state === 'release').length === aReleasesBeforeBExit + 1,
    'herdr A own exit release', 60_000)
    paneA.assertOwnership({ paneId: clientA.herdr!.paneId, ppid: clientA.ready.businessPid })
    paneB.assertOwnership({ paneId: clientB.herdr!.paneId, ppid: clientB.ready.businessPid })
    hostObserver.assertEmpty('the Split Host at the end')
    const hostAfter = await scene.hostStatus(host)
    expect(hostAfter.localHost?.hostPid, 'the Host PID changed').toBe(hostPid)
    expect(hostAfter.localHost?.instanceId, 'the Host instance changed').toBe(hostInstanceId)
    await scene.stopHost(host)
    expect(readHerdrInvocations(host.herdr!.logPath),
      'the stopped Host reported a Pane').toHaveLength(0)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    await disposeScene(scene, primaryError, 'Herdr surface status')
  }
})

test.skipIf(process.platform !== 'linux')('reports a real Host Question as blocked and returns to working and idle after answering', async () => {
  const scene = await createSplitProcessScene()
  let primaryError: unknown
  try {
    const host = await scene.startHost({ scenario: 'question', herdr: true })
    expect(host.herdr, 'the Host has no controlled Herdr fixture').not.toBeNull()
    const hostObserver = observeHerdrPane(host.herdr!)
    const client = await scene.startClient({
      label: 'herdr-question',
      ...clientDirectories(scene, 'herdr-question'),
      herdr: true,
    })
    expect(client.herdr, 'the Question Client has no controlled Herdr fixture').not.toBeNull()
    const pane = observeHerdrPane(client.herdr!)
    expect(client.ready.sessionOpen).toBe(false)

    const before = new Set(await scene.sessionIds())
    await client.submit('herdr question prompt')
    const sessionId = await scene.waitForNewSessionId(before, 'herdr Question Session')
    const call = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
      'herdr Question tool/call')
    const callId = String(call.data?.callId)
    expect(callId, 'the Question has no call identity').not.toBe('')
    await pane.waitForStates(['blocked'], 'herdr Question blocked')
    // The reporter observes the logical blocked state before the modal paints;
    // the modal is the human answer seat and must be proven before typing.
    const frame = await waitForFrame(client, current => current.includes('[1] Proceed'),
      'herdr Question modal', 120_000)
    expect(frame, 'the real Question modal is not painted').toContain('[1] Proceed')

    // The legal answer goes through the real modal and its review step.
    await client.type('1')
    const review = await (async () => {
      const started = Date.now()
      for (;;) {
        const current = await client.text()
        if (current.includes('Review your answer before submit')) return current
        if (Date.now() - started >= 30_000) throw new Error('the Question review step was never painted')
        await sleep(50)
      }
    })()
    expect(review, 'the Question review step is missing').toContain('Review your answer before submit')
    const stateCut = herdrPaneStates(pane.invocations()).length
    await client.press('Enter')
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'question-settled' && event.sessionId === sessionId,
      'herdr Question settled through the modal')
    const result = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === callId,
      'herdr Question exact tool result')
    expect(result.data?.message?.isError, 'the Question result reported an error').not.toBe(true)
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'turn/end' && event.data?.reason?.kind === 'completed',
      'herdr Question Turn completed')
    await pane.waitFor(invocations => {
      const suffix = herdrPaneStates(invocations).slice(stateCut)
      const working = suffix.indexOf('working')
      const idle = suffix.indexOf('idle')
      return working >= 0 && idle > working
    }, 'herdr Question working then idle', 120_000)
    {
      const suffix = herdrPaneStates(pane.invocations()).slice(stateCut)
      const first = suffix.find(state => state !== 'release')
      expect(first, 'the answer did not return the Pane to working').toBe('working')
      expect(suffix.indexOf('idle'), 'the completed Turn did not report idle').toBeGreaterThan(suffix.indexOf('working'))
    }

    await clearComposer(client, { label: 'herdr Question before exit' })
    await client.exitGracefully()
    await pane.waitFor(invocations =>
      herdrPaneStates(invocations).filter(state => state === 'release').length === 1,
    'herdr Question own exit release', 60_000)
    pane.assertOwnership({ paneId: client.herdr!.paneId, ppid: client.ready.businessPid })
    hostObserver.assertEmpty('the Split Host during the Question')
    await scene.stopHost(host)
    expect(readHerdrInvocations(host.herdr!.logPath),
      'the stopped Host reported a Pane').toHaveLength(0)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    await disposeScene(scene, primaryError, 'Herdr Question status')
  }
})
