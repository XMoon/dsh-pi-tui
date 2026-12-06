/**
 * Split-process business anchor: the Herdr Session publication.
 *
 * ONE Client-local reporter follows the committed main-owner Session across a
 * real `/new`, publishes the exact daemon resume argv, withdraws its Pane on a
 * real carrier loss, and re-registers only the CURRENT Session on the new
 * generation. The Split Host is given a complete Herdr environment and must
 * never publish a Session of its own.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
  herdrCommandKinds,
  herdrDaemonResumeArgv,
  herdrFirstReleaseSeqAfter,
  herdrFirstWorkingSeqAfter,
  herdrPaneStates,
  herdrPaneStatesAfter,
  herdrSessionReports,
  herdrSessionReportsAfter,
  observeHerdrPane,
  readClientRecords,
  readHerdrInvocations,
  waitForClientRecordAfter,
  type HerdrSessionReport,
} from '../../../support/split-process-herdr.ts'
import {
  clearComposer,
  makeProjectRoot,
  submitLine,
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

function messageText(message: Record<string, any> | undefined): string {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part?.text === 'string' ? part.text : '').join('')
}

function assertDaemonResume(report: HerdrSessionReport, sessionId: string): void {
  expect(report.sessionId, 'the reported Session identity changed').toBe(sessionId)
  expect(report.resumeArgv, 'the reported resume argv is not the exact daemon target')
    .toEqual(herdrDaemonResumeArgv('pi-tui', sessionId))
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
  expectedSessionId?: string,
): Promise<{ sessionId: string; turn: number }> {
  const before = expectedSessionId === undefined ? new Set(await scene.sessionIds()) : undefined
  const eventBoundary = (scene.sessionEvents(expectedSessionId ?? '') ?? []).length
  await client.submit(prompt)
  const sessionId = expectedSessionId
    ?? await scene.waitForNewSessionId(before!, `${client.label}: new Session`)
  await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
    event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
    `${client.label}: held Turn`)
  const start = await scene.waitForSessionEvent(sessionId, eventBoundary,
    event => event.type === 'turn/start',
    `${client.label}: turn/start`)
  const turn = start.data?.turn
  expect(turn, `${client.label}: turn/start has no numeric identity`).toBeTypeOf('number')
  return { sessionId, turn: turn as number }
}

test.skipIf(process.platform !== 'linux')('publishes only the committed current Session and re-registers it after generation loss', async () => {
  const scene = await createSplitProcessScene()
  let primaryError: unknown
  try {
    const host = await scene.startHost({ scenario: 'long-turn', herdr: true })
    expect(host.herdr, 'the Host has no controlled Herdr fixture').not.toBeNull()
    const hostObserver = observeHerdrPane(host.herdr!)
    const hostPid = host.ready.localHost?.hostPid
    const hostInstanceId = host.ready.localHost?.instanceId

    const client = await scene.startClient({
      label: 'herdr-publication',
      ...clientDirectories(scene, 'herdr-publication'),
      herdr: true,
    })
    expect(client.herdr, 'the Client has no controlled Herdr fixture').not.toBeNull()
    const pane = observeHerdrPane(client.herdr!)
    expect(client.ready.sessionOpen).toBe(false)

    // Sessionless: no Session may be reported and no previous status owned one.
    expect(readClientRecords(client).filter(record => record.m4b2s === 'surface-status')
      .some(record => record.sessionOpen === true), 'the Client opened a Session before the first prompt').toBe(false)
    expect(herdrSessionReports(pane.invocations()), 'a sessionless Client reported a Session').toHaveLength(0)

    // First real prompt: canonical Session A and its held Turn.
    const promptA = 'herdr publication A'
    const a = await startHeldTurn(scene, host, client, promptA)
    await pane.waitFor(invocations => herdrSessionReports(invocations)
      .some(report => report.sessionId === a.sessionId), 'herdr publication Session A')
    const reportsA = herdrSessionReports(pane.invocations())
    const reportA = reportsA.find(report => report.sessionId === a.sessionId)
    expect(reportA, 'Session A has no Herdr report').toBeDefined()
    assertDaemonResume(reportA!, a.sessionId)
    const kindsA = herdrCommandKinds(pane.invocations())
    expect(kindsA.indexOf('state'), 'the first state registration is missing').toBeGreaterThanOrEqual(0)
    expect(kindsA.indexOf('session'), 'the first Session report is missing').toBeGreaterThanOrEqual(0)
    expect(kindsA.indexOf('state'), 'the Session report preceded the first state registration')
      .toBeLessThan(kindsA.indexOf('session'))

    // The real `/new` owner change publishes B; a late A must never follow it.
    await submitLine(client, '/new', 'herdr publication /new')
    const ownerB = await client.waitForSurfaceStatus(record =>
      record.transport === 'connected' && record.sessionOpen === true
      && typeof record.openSessionId === 'string' && record.openSessionId !== a.sessionId,
    'herdr publication committed Session B')
    const sessionB = String(ownerB.openSessionId)
    await pane.waitFor(invocations => herdrSessionReports(invocations)
      .some(report => report.sessionId === sessionB), 'herdr publication Session B')
    const afterB = herdrSessionReports(pane.invocations())
    const bReportIndex = afterB.findIndex(report => report.sessionId === sessionB)
    expect(bReportIndex, 'Session B was never reported').toBeGreaterThanOrEqual(0)
    expect(afterB.slice(bReportIndex).every(report => report.sessionId === sessionB),
      `Session A arrived after Session B: ${JSON.stringify(afterB.map(report => report.sessionId))}`).toBe(true)
    assertDaemonResume(afterB.at(-1)!, sessionB)

    // A second held Turn on the CURRENT Session B.
    const promptB = 'herdr publication B'
    const b = await startHeldTurn(scene, host, client, promptB, sessionB)
    await pane.waitFor(invocations => herdrPaneStates(invocations).at(-1) === 'working',
      'herdr publication B working', 120_000)
    expect(b.sessionId).toBe(sessionB)

    const beforeLoss = await client.waitForSurfaceStatus(record =>
      record.transport === 'connected' && typeof record.generationId === 'number'
      && record.sessionOpen === true && record.openSessionId === sessionB,
    'herdr publication live status')
    const recordCut = clientRecordCount(client)
    const lossCut = pane.invocations().length
    let lossReleaseSeq: number | undefined

    // Real carrier loss with the Host paused: an ordered withdrawal lands while
    // the generation is invalid, and no Session may be published in that gap.
    try {
      await scene.holdHerdrHostForCarrierGap(host)
      await client.signal('SIGUSR1')
      await waitForClientRecordAfter(client, recordCut,
        record => record.m4b2s === 'qualification' && record.op === 'drop-websocket',
        'herdr publication qualification mux drop')
      await waitForClientRecordAfter(client, recordCut,
        record => record.m4b2s === 'surface-status' && record.transport !== 'connected'
          && record.generationId === undefined,
        'herdr publication lost generation')
      await pane.waitFor(invocations => herdrFirstReleaseSeqAfter(invocations, lossCut) !== undefined,
        'herdr publication ordered release inside the hold window', 60_000)
      const lossInvocations = pane.invocations()
      lossReleaseSeq = herdrFirstReleaseSeqAfter(lossInvocations, lossCut)
      expect(lossReleaseSeq, 'the ordered release is absent').toBeTypeOf('number')
      expect(herdrPaneStatesAfter(lossInvocations, lossReleaseSeq!)
        .filter(state => state !== 'release'),
      'the loss window fabricated a Pane state after the release').toHaveLength(0)
      expect(herdrSessionReportsAfter(lossInvocations, lossReleaseSeq!),
        'the loss window published a Session after the release').toHaveLength(0)
      expect(existsSync(holdPath(host)), 'the carrier hold released the held Turns').toBe(false)
      expect((scene.sessionEvents(sessionB) ?? []).some(event =>
        event.type === 'turn/end' && event.data?.turn === b.turn),
      'the carrier hold settled the held Turn').toBe(false)
    } finally {
      await scene.releaseHerdrHostCarrierGap(host)
    }

    const rolled = await waitForClientRecordAfter(client, recordCut,
      record => record.m4b2s === 'surface-status' && record.transport === 'connected'
        && typeof record.generationId === 'number' && record.generationId !== beforeLoss.generationId
        && record.sessionOpen === true && record.openSessionId === sessionB
        && record.surfaceMounted === true,
      'herdr publication requalified generation')
    expect(rolled.pid, 'the rollover changed the business PID').toBe(beforeLoss.pid)
    expect(rolled.surfaceRevision, 'the rollover changed the surface revision').toBe(beforeLoss.surfaceRevision)
    expect(rolled.host?.hostPid, 'the rollover changed the Host PID').toBe(beforeLoss.host?.hostPid)
    expect(rolled.host?.instanceId, 'the rollover changed the Host instance').toBe(beforeLoss.host?.instanceId)

    const freshWorkingInvocations = await pane.waitFor(invocations => {
      const states = herdrPaneStatesAfter(invocations, lossReleaseSeq!)
      const workingAt = states.indexOf('working')
      return workingAt >= 0 && !states.slice(0, workingAt).includes('idle')
    }, 'herdr publication requalified working', 120_000)
    const freshWorkingSeq = herdrFirstWorkingSeqAfter(freshWorkingInvocations, lossReleaseSeq!)
    expect(freshWorkingSeq, 'the requalification did not register a working state').toBeTypeOf('number')
    {
      const states = herdrPaneStatesAfter(freshWorkingInvocations, lossReleaseSeq!)
      expect(states.slice(0, states.indexOf('working')).filter(state => state !== 'release'),
        'the requalification fabricated a Pane state before working').toHaveLength(0)
      expect(herdrSessionReportsAfter(freshWorkingInvocations, lossReleaseSeq!)
        .filter(report => report.seq < freshWorkingSeq!),
      'the requalification published a Session before the working state').toHaveLength(0)
    }
    await pane.waitFor(invocations => herdrSessionReports(invocations)
      .some(report => report.sessionId === sessionB && report.seq > freshWorkingSeq!),
    'herdr publication re-registered current Session B', 120_000)
    {
      const fresh = herdrSessionReportsAfter(pane.invocations(), lossReleaseSeq!)
      expect(fresh.every(report => report.sessionId === sessionB),
        `a late Session followed the requalification: ${JSON.stringify(fresh.map(report => report.sessionId))}`).toBe(true)
      for (const report of fresh) assertDaemonResume(report, sessionB)
    }
    expect(existsSync(holdPath(host)), 'the requalification released the held Turns').toBe(false)

    // A second real Pane on the SAME held Session starts from the Host's
    // opening running truth; the first Pane must stay working.
    const peer = await scene.startClient({
      label: 'herdr-publication-peer',
      ...clientDirectories(scene, 'herdr-publication-peer'),
      sessionId: sessionB,
      herdr: true,
    })
    expect(peer.herdr, 'the peer Pane has no controlled Herdr fixture').not.toBeNull()
    const peerPane = observeHerdrPane(peer.herdr!)
    expect(peer.ready.openSessionId, 'the peer Pane attached another Session').toBe(sessionB)
    expect(peer.ready.hostPid, 'the peer Pane attached another Host').toBe(hostPid)
    expect(peer.ready.instanceId, 'the peer Pane attached another Host instance').toBe(hostInstanceId)
    expect(peer.ready.businessPid, 'the two Panes share one business PID').not.toBe(client.ready.businessPid)
    await peerPane.waitForStates(['working'], 'herdr publication peer opening working')
    await pane.waitFor(invocations => herdrPaneStates(invocations).at(-1) === 'working',
      'herdr publication first Pane still working after the peer opened')
    expect(existsSync(holdPath(host)), 'the peer opening released the held Turns').toBe(false)

    // The peer exit withdraws ONLY its own Pane: the Host work and the original
    // Pane stay working while the Turns are still held.
    const paneReleasesBeforePeerExit = releaseCount(pane.invocations())
    const peerReleasesBeforeExit = releaseCount(peerPane.invocations())
    await clearComposer(peer, { label: 'herdr publication peer before exit' })
    await peer.exitGracefully()
    await peerPane.waitFor(invocations => releaseCount(invocations) === peerReleasesBeforeExit + 1,
      'herdr publication peer own exit release', 60_000)
    expect(releaseCount(pane.invocations()), 'the peer exit withdrew the original Pane')
      .toBe(paneReleasesBeforePeerExit)
    await pane.waitFor(invocations => herdrPaneStates(invocations).at(-1) === 'working',
      'herdr publication first Pane still working after the peer exit')
    expect(existsSync(holdPath(host)), 'the peer exit released the held Turns').toBe(false)
    expect((scene.sessionEvents(sessionB) ?? []).some(event =>
      event.type === 'turn/end' && event.data?.turn === b.turn),
    'the peer exit settled the held Turn').toBe(false)

    // Release the one barrier: BOTH real Turns complete; the current Session B
    // reports idle; no prompt is replayed and no Turn is cancelled.
    await pane.waitFor(invocations => herdrPaneStates(invocations).at(-1) === 'working',
      'herdr publication current working before the release', 120_000)
    const idleCut = pane.invocations().length
    writeFileSync(holdPath(host), 'release\n', { mode: 0o600, flag: 'wx' })
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'long-turn-released' && event.sessionId === a.sessionId,
      'herdr publication Turn A released')
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'long-turn-released' && event.sessionId === sessionB,
      'herdr publication Turn B released')
    await scene.waitForSessionEvent(a.sessionId, 0,
      event => event.type === 'turn/end' && event.data?.turn === a.turn && event.data?.reason?.kind === 'completed',
      'herdr publication Turn A completed')
    await scene.waitForSessionEvent(sessionB, 0,
      event => event.type === 'turn/end' && event.data?.turn === b.turn && event.data?.reason?.kind === 'completed',
      'herdr publication Turn B completed')
    await pane.waitFor(invocations => herdrPaneStates(invocations.slice(idleCut)).includes('idle'),
      'herdr publication idle after the completed Turn', 120_000)
    {
      const suffix = herdrPaneStates(pane.invocations().slice(idleCut)).filter(state => state !== 'release')
      expect(suffix[0], 'the idle did not follow the release cut').toBe('idle')
    }
    const eventsA = scene.sessionEvents(a.sessionId) ?? []
    const eventsB = scene.sessionEvents(sessionB) ?? []
    expect(eventsA.filter(event => event.type === 'user/message'
      && messageText(event.data) === promptA), 'Turn A occurrence was replayed').toHaveLength(1)
    expect(eventsB.filter(event => event.type === 'user/message'
      && messageText(event.data) === promptB), 'Turn B occurrence was replayed').toHaveLength(1)
    expect((await client.waitForSurfaceStatus(LIVE_ON(sessionB), 'herdr publication current owner')).openSessionId)
      .toBe(sessionB)

    // Normal exit: the primary Pane still holds the ONLY release counted from
    // the sibling-exit cut, then adds exactly one own release. Reusing the
    // original cut prevents a delayed extra release from being folded into the
    // baseline.
    expect(releaseCount(pane.invocations()), 'the primary Pane took another release before its own exit')
      .toBe(paneReleasesBeforePeerExit)
    await clearComposer(client, { label: 'herdr publication before exit' })
    await client.exitGracefully()
    await pane.waitFor(invocations => releaseCount(invocations) === paneReleasesBeforePeerExit + 1,
      'herdr publication own exit release', 60_000)
    {
      const kinds = herdrCommandKinds(pane.invocations())
      const releaseAt = kinds.lastIndexOf('release')
      expect(kinds.some((kind, index) => kind === 'session' && index > releaseAt),
        'a Session was reported after the terminal release').toBe(false)
    }
    {
      const finalInvocations = readHerdrInvocations(client.herdr!.logPath)
      const reports = herdrSessionReports(finalInvocations)
      const firstB = reports.findIndex(report => report.sessionId === sessionB)
      expect(firstB, 'the final log has no Session B report').toBeGreaterThanOrEqual(0)
      expect(reports.slice(firstB).every(report => report.sessionId === sessionB),
        `a late Session followed B in the final log: ${JSON.stringify(reports.slice(firstB).map(report => report.sessionId))}`).toBe(true)
      for (const report of reports.slice(firstB)) assertDaemonResume(report, sessionB)
    }
    pane.assertOwnership({ paneId: client.herdr!.paneId, ppid: client.ready.businessPid })
    peerPane.assertOwnership({ paneId: peer.herdr!.paneId, ppid: peer.ready.businessPid })
    hostObserver.assertEmpty('the Split Host during the publication journey')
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
    await disposeScene(scene, primaryError, 'Herdr Session publication')
  }
})
