/**
 * Split-process business anchor: the abrupt Herdr lifecycle.
 *
 * A real Client business kill must leave the sibling Pane and the Host-owned
 * held Turn untouched. A real Host SIGKILL must lose the old generation's
 * business qualification: the surviving Client withdraws its own Pane and
 * fail-closes on a replacement Host, while a fresh Client authenticates the
 * successor and publishes its own Session. No real Herdr shell fallback is
 * claimed.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { expect, test } from 'vitest'

import {
  composerDraft,
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  assertHerdrPaneOwnership,
  clientRecordCount,
  herdrCommandKinds,
  herdrFirstReleaseSeqAfter,
  herdrPaneStates,
  herdrPaneStatesAfter,
  herdrSessionReports,
  herdrSessionReportsAfter,
  observeHerdrPane,
  readClientRecords,
  readHerdrInvocations,
  waitForClientRecordAfter,
} from '../../../support/split-process-herdr.ts'
import {
  makeProjectRoot,
} from '../../../support/split-process-skills-ui.ts'

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  waitForC1WorkEvent(
    root: string,
    predicate: (event: WorkEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<WorkEvent>
}

const LIVE_ON = (sessionId: string) => (record: Record<string, any>): boolean =>
  record.transport === 'connected' && record.surfaceMounted === true
  && record.sessionOpen === true && record.openSessionId === sessionId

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

function releaseCount(invocations: ReturnType<typeof readHerdrInvocations>): number {
  return herdrPaneStates(invocations).filter(state => state === 'release').length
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

async function waitForComposerDraft(client: SplitProcessClient, expected: string, label: string): Promise<void> {
  const started = Date.now()
  for (;;) {
    const draft = composerDraft(await client.text())
    if (draft === expected) return
    if (Date.now() - started >= 30_000) {
      throw new Error(`${label}: composer draft was ${JSON.stringify(draft)}, expected ${JSON.stringify(expected)}`)
    }
    await sleep(25)
  }
}

test.skipIf(process.platform !== 'linux')('keeps a sibling Herdr pane and held Turn after a Client business kill', async () => {
  const scene = await createSplitProcessScene()
  let primaryError: unknown
  try {
    const host = await scene.startHost({ scenario: 'long-turn', herdr: true })
    expect(host.herdr, 'the Host has no controlled Herdr fixture').not.toBeNull()
    const hostObserver = observeHerdrPane(host.herdr!)
    const hostPid = host.ready.localHost?.hostPid
    const hostInstanceId = host.ready.localHost?.instanceId

    // Pane A dies by a real business SIGKILL; Pane B stays attached.
    const clientA = await scene.startClient({
      label: 'herdr-lifecycle-a',
      ...clientDirectories(scene, 'herdr-lifecycle-a'),
      terminal: 'business-kill',
      herdr: true,
    })
    expect(clientA.herdr, 'Pane A has no controlled Herdr fixture').not.toBeNull()
    const paneA = observeHerdrPane(clientA.herdr!)
    const prompt = 'herdr lifecycle held prompt'
    const { sessionId, turn } = await startHeldTurn(scene, host, clientA, prompt)
    await paneA.waitForStates(['working'], 'herdr lifecycle A working')
    await paneA.waitFor(invocations => herdrSessionReports(invocations)
      .some(report => report.sessionId === sessionId), 'herdr lifecycle A Session report', 60_000)

    const clientB = await scene.startClient({
      label: 'herdr-lifecycle-b',
      ...clientDirectories(scene, 'herdr-lifecycle-b'),
      sessionId,
      herdr: true,
    })
    expect(clientB.herdr, 'Pane B has no controlled Herdr fixture').not.toBeNull()
    const paneB = observeHerdrPane(clientB.herdr!)
    expect(clientB.ready.openSessionId, 'Pane B attached another Session').toBe(sessionId)
    await paneB.waitForStates(['working'], 'herdr lifecycle B opening working')
    await paneB.waitFor(invocations => herdrSessionReports(invocations)
      .some(report => report.sessionId === sessionId), 'herdr lifecycle B Session report', 60_000)
    expect(clientA.ready.businessPid, 'the two Panes share one business PID').not.toBe(clientB.ready.businessPid)

    const aPaneCut = paneA.invocations().length
    const bReleasesBeforeKill = releaseCount(paneB.invocations())
    const bStatusBeforeKill = await clientB.waitForSurfaceStatus(LIVE_ON(sessionId), 'herdr lifecycle B live owner')
    const killed = await clientA.killBusiness()
    expect(killed.pid, 'the business kill targeted another PID').toBe(clientA.ready.businessPid)
    expect(killed.birth, 'the business kill carries no kernel birth').toBeTypeOf('string')
    const exitA = await clientA.waitForExit(60_000)
    expect(exitA.signal === 'SIGKILL' || exitA.code === 137,
      `Pane A was not SIGKILLed: ${JSON.stringify(exitA)}`).toBe(true)
    await clientA.close()
    expect(clientA.closed, 'Pane A was not settled by its declared close').toBe(true)
    assertHerdrPaneOwnership(paneA.invocations(),
      { paneId: clientA.herdr!.paneId, ppid: clientA.ready.businessPid })

    // The killed process can never dispatch its own release; an already
    // dispatched child may still finish, but no withdrawal may be added.
    expect(herdrCommandKinds(paneA.invocations()).slice(aPaneCut),
      'the SIGKILLed Pane reported a withdrawal').not.toContain('release')
    expect(releaseCount(paneB.invocations()), 'Pane B was withdrawn by Pane A death').toBe(bReleasesBeforeKill)
    await paneB.waitFor(invocations => herdrPaneStates(invocations).at(-1) === 'working',
      'herdr lifecycle B still working after Pane A died')
    const bStatusAfterKill = await clientB.waitForSurfaceStatus(LIVE_ON(sessionId),
      'herdr lifecycle B still owns the Session after Pane A died')
    expect(bStatusAfterKill.pid, 'Pane B business PID changed').toBe(bStatusBeforeKill.pid)
    expect(bStatusAfterKill.host?.hostPid, 'Pane B Host PID changed').toBe(bStatusBeforeKill.host?.hostPid)
    expect(bStatusAfterKill.host?.instanceId, 'Pane B Host instance changed').toBe(bStatusBeforeKill.host?.instanceId)
    expect(existsSync(holdPath(host)), 'Pane A death released the held Turn').toBe(false)
    expect((scene.sessionEvents(sessionId) ?? []).some(event => event.type === 'turn/end'),
      'Pane A death settled the held Turn').toBe(false)

    // The Host-owned Turn completes for the surviving Pane only, and Pane B's
    // own normal exit disposes exactly its Pane.
    writeFileSync(holdPath(host), 'release\n', { mode: 0o600, flag: 'wx' })
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'long-turn-released' && event.sessionId === sessionId,
      'herdr lifecycle Turn released')
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'turn/end' && event.data?.turn === turn && event.data?.reason?.kind === 'completed',
      'herdr lifecycle Turn completed')
    await paneB.waitForStates(['working', 'idle'], 'herdr lifecycle B idle after the completed Turn')
    const releasesBeforeBExit = releaseCount(paneB.invocations())
    await clientB.exitGracefully()
    await paneB.waitFor(invocations => releaseCount(invocations) === releasesBeforeBExit + 1,
      'herdr lifecycle B own exit release', 60_000)
    expect(releaseCount(paneA.invocations()), 'the killed Pane reported a withdrawal').toBe(0)
    paneB.assertOwnership({ paneId: clientB.herdr!.paneId, ppid: clientB.ready.businessPid })
    hostObserver.assertEmpty('the Split Host during the business kill')
    const hostAfter = await scene.hostStatus(host)
    expect(hostAfter.localHost?.hostPid, 'the Host PID changed').toBe(hostPid)
    expect(hostAfter.localHost?.instanceId, 'the Host instance changed').toBe(hostInstanceId)
    await scene.stopHost(host)
    expect(readHerdrInvocations(host.herdr!.logPath), 'the Split Host reported a Pane after its stop')
      .toHaveLength(0)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    await disposeScene(scene, primaryError, 'Herdr Client business kill')
  }
})

test.skipIf(process.platform !== 'linux')('withdraws the stale Herdr pane after Host death and authenticates a fresh reporter', async () => {
  const scene = await createSplitProcessScene()
  let primaryError: unknown
  try {
    const host = await scene.startHost({ scenario: 'long-turn', crashSignal: 'SIGKILL', herdr: true })
    expect(host.herdr, 'the Host has no controlled Herdr fixture').not.toBeNull()
    const hostObserver = observeHerdrPane(host.herdr!)
    const oldHostLogPath = host.herdr!.logPath
    const oldInstanceId = host.ready.localHost?.instanceId

    const clientC = await scene.startClient({
      label: 'herdr-lifecycle-c',
      ...clientDirectories(scene, 'herdr-lifecycle-c'),
      terminal: 'host-replacement-refusal',
      herdr: true,
    })
    expect(clientC.herdr, 'the stale Client has no controlled Herdr fixture').not.toBeNull()
    const paneC = observeHerdrPane(clientC.herdr!)
    const prompt = 'herdr lifecycle host crash prompt'
    const { sessionId, turn } = await startHeldTurn(scene, host, clientC, prompt)
    await paneC.waitForStates(['working'], 'herdr lifecycle C working')
    await paneC.waitFor(invocations => herdrSessionReports(invocations)
      .some(report => report.sessionId === sessionId), 'herdr lifecycle C Session publication', 60_000)
    const sessionReport = herdrSessionReports(paneC.invocations()).find(report => report.sessionId === sessionId)
    expect(sessionReport, 'the stale Client never reported its Session').toBeDefined()
    const beforeCrash = await clientC.waitForSurfaceStatus(LIVE_ON(sessionId), 'herdr lifecycle C live owner')
    const blockedDraft = 'herdr unsent draft blocks automatic replacement'
    await clientC.type(blockedDraft)
    await waitForComposerDraft(clientC, blockedDraft, 'herdr lifecycle C unsent draft')

    // A real Host SIGKILL: no fake stop, no released barrier.
    const recordCut = clientRecordCount(clientC)
    const lossCut = paneC.invocations().length
    let lossReleaseSeq: number | undefined
    await scene.signalEntry(host, 'SIGKILL')
    const oldHostTerminal = await scene.finishEntry(host)
    expect(oldHostTerminal.exit, 'the old Host did not end as a real SIGKILL')
      .toEqual({ code: null, signal: 'SIGKILL' })
    expect(oldHostTerminal.outcome, 'the old Host terminal is not a business crash').toBe('business-crash')
    expect(existsSync(holdPath(host)), 'the Host crash released the held Turn').toBe(false)
    expect((scene.sessionEvents(sessionId) ?? []).some(event =>
      event.type === 'turn/end' && event.data?.turn === turn && event.data?.reason?.kind === 'completed'),
    'the old Host crash claimed the held Turn completed').toBe(false)

    // The surviving Client loses its qualification, withdraws its Pane and
    // never re-registers a stale state/Session on the dead generation.
    const lost = await waitForClientRecordAfter(clientC, recordCut,
      record => record.m4b2s === 'surface-status' && record.transport !== 'connected'
        && record.generationId === undefined,
      'herdr lifecycle C lost generation')
    expect(lost.host?.instanceId, 'the stale Client dropped the wrong Host identity').toBe(oldInstanceId)
    expect((await clientC.state()).exited, 'the stale Client treated the Host death as an immediate exit').toBe(false)
    await paneC.waitFor(invocations => herdrFirstReleaseSeqAfter(invocations, lossCut) !== undefined,
      'herdr lifecycle C ordered withdrawal after the Host death', 90_000)
    {
      const lossInvocations = paneC.invocations()
      lossReleaseSeq = herdrFirstReleaseSeqAfter(lossInvocations, lossCut)
      expect(lossReleaseSeq, 'the ordered withdrawal is absent').toBeTypeOf('number')
      expect(herdrPaneStatesAfter(lossInvocations, lossReleaseSeq!)
        .filter(state => state !== 'release'),
      'the dead generation fabricated a Pane state after the withdrawal').toHaveLength(0)
      expect(herdrSessionReportsAfter(lossInvocations, lossReleaseSeq!),
        'the dead generation published a Session after the withdrawal').toHaveLength(0)
    }

    // A successor Host in the same Scene refuses the old Client's stale
    // generation and owns the new identity.
    const successor = await scene.startHost({ scenario: 'long-turn', herdr: true })
    expect(successor.hostId, 'the successor reused the old Host identity').not.toBe(host.hostId)
    expect(successor.herdr!.logPath, 'the successor reused the old Host Herdr fixture').not.toBe(oldHostLogPath)
    const successorInstanceId = successor.ready.localHost?.instanceId
    expect(successorInstanceId, 'the successor published no identity').not.toBe(oldInstanceId)

    const failure = await waitForClientRecordAfter(clientC, recordCut,
      record => record.m4a0 === 'failure' && record.code === 'HOST_IDENTITY_MISMATCH',
      'herdr lifecycle C replacement refusal')
    expect(failure.phase, 'the refusal is not fail-closed').toBeTypeOf('string')
    const exitC = await clientC.waitForExit(60_000)
    expect(exitC, 'the stale Client refusal exit').toMatchObject({ code: 1, signal: null })
    const terminalC = await clientC.text()
    expect(terminalC, 'the Herdr Client terminal names the committed Session').toContain(`Session: ${sessionId}`)
    expect(terminalC, 'the Herdr Client terminal explains the blocked automatic handoff').toContain(
      'Automatic recovery: unavailable — unsent draft text is present.')
    expect(terminalC, 'the Herdr Client terminal does not claim the draft was preserved').toContain(
      'Local unsent content is not restored by exiting.')
    expect(terminalC, 'the Herdr Client terminal gives the exact resume command').toContain(
      `dsh --profile pi-tui --session ${sessionId}`)
    const closedC = await clientC.close()
    expect(closedC, 'the stale Client verified close').toMatchObject({ code: 1, signal: null })
    expect(clientC.closed, 'the stale Client refusal was not settled by its declared close').toBe(true)
    expect(readClientRecords(clientC).some(record => record.m4b2s === 'surface-status'
      && record.transport === 'connected' && record.generationId !== undefined
      && record.host?.instanceId === successorInstanceId),
    'the stale Client adopted the successor generation').toBe(false)
    {
      const finalInvocations = readHerdrInvocations(clientC.herdr!.logPath)
      expect(lossReleaseSeq, 'no post-loss withdrawal cut was recorded').toBeTypeOf('number')
      expect(herdrSessionReportsAfter(finalInvocations, lossReleaseSeq!),
        'a stale Session was reported after the post-loss withdrawal').toHaveLength(0)
      expect(herdrPaneStatesAfter(finalInvocations, lossReleaseSeq!)
        .filter(state => state !== 'release'),
      'a stale Pane state was reported after the post-loss withdrawal').toHaveLength(0)
    }
    paneC.assertOwnership({ paneId: clientC.herdr!.paneId, ppid: clientC.ready.businessPid })
    expect(readHerdrInvocations(oldHostLogPath), 'the dead Host reported a Pane').toHaveLength(0)

    // A fresh Client authenticates the successor and creates its own Session.
    const clientD = await scene.startClient({
      label: 'herdr-lifecycle-d',
      ...clientDirectories(scene, 'herdr-lifecycle-d'),
      herdr: true,
    })
    expect(clientD.herdr!.paneId, 'the fresh Client reused the old Pane identity').not.toBe(clientC.herdr!.paneId)
    expect(clientD.ready.businessPid, 'the fresh Client reused the dead Client PID')
      .not.toBe(clientC.ready.businessPid)
    expect(clientD.ready.instanceId, 'the fresh Client did not authenticate the successor').toBe(successorInstanceId)
    const paneD = observeHerdrPane(clientD.herdr!)
    const fresh = await startHeldTurn(scene, successor, clientD, 'herdr lifecycle fresh prompt')
    expect(fresh.sessionId, 'the successor Host replayed the old Session').not.toBe(sessionId)
    await paneD.waitForStates(['working'], 'herdr lifecycle D working')
    await paneD.waitFor(invocations => herdrSessionReports(invocations)
      .some(report => report.sessionId === fresh.sessionId), 'herdr lifecycle D Session publication')
    for (const report of herdrSessionReports(paneD.invocations())) {
      expect(report.resumeArgv, 'the fresh Session report is not the exact daemon target').toEqual(
        ['dsh', '--profile', 'pi-tui', '--session', fresh.sessionId],
      )
    }
    writeFileSync(holdPath(successor), 'release\n', { mode: 0o600, flag: 'wx' })
    await fixtureHelpers.waitForC1WorkEvent(successor.workloadRoot!,
      event => event.kind === 'long-turn-released' && event.sessionId === fresh.sessionId,
      'herdr lifecycle D Turn released')
    await scene.waitForSessionEvent(fresh.sessionId, 0,
      event => event.type === 'turn/end' && event.data?.turn === fresh.turn
        && event.data?.reason?.kind === 'completed',
      'herdr lifecycle D Turn completed')
    await paneD.waitForStates(['working', 'idle'], 'herdr lifecycle D idle after the completed Turn')
    const dReleasesBeforeExit = releaseCount(paneD.invocations())
    await clientD.exitGracefully()
    await paneD.waitFor(invocations => releaseCount(invocations) === dReleasesBeforeExit + 1,
      'herdr lifecycle D own exit release', 60_000)
    paneD.assertOwnership({ paneId: clientD.herdr!.paneId, ppid: clientD.ready.businessPid })
    const successorAfter = await scene.hostStatus(successor)
    expect(successorAfter.localHost?.instanceId, 'the successor identity changed').toBe(successorInstanceId)
    await scene.stopHost(successor)
    expect(readHerdrInvocations(successor.herdr!.logPath), 'the successor Host reported a Pane after its stop')
      .toHaveLength(0)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    await disposeScene(scene, primaryError, 'Herdr Host death')
  }
})
