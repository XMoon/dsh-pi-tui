/**
 * Split-process business anchor: the standing and live Host skill catalog.
 *
 * Two independent real scenes drive the official Sessionless standing endpoint
 * and a real live Session through the mounted TUI: the Host filesystem is the
 * only change sink, the official `skills/change` watcher is the only refresh
 * trigger, and every painted completion row comes from the real detached human
 * catalog. Skill bodies never reach metadata or the screen.
 */

import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  addHostDirectory,
  catalogLogOffset,
  clientRecordsAfter,
  clearComposer,
  closeWorkspaceTree,
  deleteSkill,
  makeProjectRoot,
  openWorkspaceTree,
  readSkillFaultReads,
  skillFaultReadCount,
  skillObservationDir,
  submitLine,
  waitForCatalogApply,
  waitForClientRecordAfter,
  waitForComposerDraft,
  waitForConfirmedDirectory,
  waitForFrame,
  waitForPaintedSkills,
  waitForSkillFaultRead,
  writeSkill,
  SKILL_BODY_SENTINEL,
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

const SESSIONLESS = (record: Record<string, any>): boolean =>
  record.transport === 'connected' && record.surfaceMounted === true && record.sessionOpen === false

const LIVE_ON = (sessionId: string) => (record: Record<string, any>): boolean =>
  record.transport === 'connected' && record.surfaceMounted === true
  && record.sessionOpen === true && record.openSessionId === sessionId

function messageText(message: Record<string, any> | undefined): string {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part?.text === 'string' ? part.text : '').join('')
}

function clientHome(scene: SplitProcessScene, label: string): string {
  const home = join(scene.workDir, 'clients', label, 'home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return home
}

async function waitForHostWatch(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  predicate: (watches: number) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<number> {
  const started = Date.now()
  for (;;) {
    const watches = Number((await scene.hostStatus(host)).skillInvalidationWatches)
    if (predicate(watches)) return watches
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: Host skillInvalidationWatches=${String(watches)} never matched within ${String(timeoutMs)}ms`)
    }
    await sleep(100)
  }
}

function holdPath(host: SplitProcessHostHandle): string {
  expect(host.holdReleasePath, 'the Host has no registered hold barrier').toBeTypeOf('string')
  return host.holdReleasePath!
}

function releaseHold(host: SplitProcessHostHandle): void {
  writeFileSync(holdPath(host), 'release\n', { mode: 0o600, flag: 'wx' })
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

test('refreshes the standing Host skill catalog without opening a Session', async () => {
  const scene = await createSplitProcessScene()
  let primaryError: unknown
  try {
    const rawHostHome = scene.installation.base.env.HOME
    expect(rawHostHome, 'the Scene installation must expose its isolated Host HOME').toBeTypeOf('string')
    const hostHome = realpathSync(rawHostHome!)
    const primaryProject = makeProjectRoot(join(hostHome, 'skills-workspace-primary'))
    const peerProject = makeProjectRoot(join(hostHome, 'skills-workspace-peer'))
    writeSkill(primaryProject, 'catalog-primary', 'PRIMARY OLD DESCRIPTION')
    writeSkill(primaryProject, 'catalog-primary-anchor', 'PRIMARY ANCHOR')
    writeSkill(peerProject, 'catalog-peer', 'PEER DESCRIPTION')
    writeSkill(peerProject, 'catalog-peer-anchor', 'PEER ANCHOR')

    // Client-local decoys: a same-named discovery from the Client HOME or the
    // Client launch project must never enter the Host-owned catalog.
    const aHome = clientHome(scene, 'standing-a')
    writeSkill(aHome, 'catalog-primary', 'CLIENT HOME DECOY')
    const clientLocalProject = makeProjectRoot(join(scene.workDir, 'clients', 'standing-b', 'launch-project'))
    writeSkill(clientLocalProject, 'catalog-primary', 'CLIENT LOCAL DECOY')
    const bHome = clientHome(scene, 'standing-b')

    const sessionsBefore = [...await scene.sessionIds()].sort()
    const logCountBefore = scene.hostSessionLogCount()
    const host = await scene.startHost({ scenario: 'skills-catalog' })
    const hostPid = host.ready.localHost?.hostPid
    const hostInstanceId = host.ready.localHost?.instanceId
    expect(await waitForHostWatch(scene, host, watches => watches === 0, 'standing Host baseline watches')).toBe(0)

    const clientA = await scene.startClient({ label: 'standing-a', cwd: primaryProject, home: aHome })
    expect(clientA.ready.sessionOpen).toBe(false)
    const welcome = await waitForConfirmedDirectory(clientA, primaryProject, 'standing A first-frame Welcome')
    expect(welcome).not.toContain('Select a Host workspace to load skills.')
    expect(welcome).not.toContain('No Host workspace selected')
    await waitForPaintedSkills(clientA, '/catalog-', {
      visible: ['PRIMARY OLD DESCRIPTION', 'PRIMARY ANCHOR'],
      absent: ['PEER DESCRIPTION', 'CLIENT HOME DECOY', 'CLIENT LOCAL DECOY', SKILL_BODY_SENTINEL],
    }, 'standing A primary catalog')
    await waitForHostWatch(scene, host, watches => watches >= 1, 'standing A Host watch')

    // The same-target incomplete observation must keep the last-good catalog.
    const faultDir = skillObservationDir(host)
    const incompleteOffset = catalogLogOffset(clientA)
    const incompleteCut = skillFaultReadCount(faultDir)
    writeFileSync(join(faultDir, 'incomplete'), 'incomplete\n', { mode: 0o600 })
    writeSkill(primaryProject, 'catalog-primary', 'PRIMARY INCOMPLETE EDIT')
    await waitForSkillFaultRead(faultDir, incompleteCut,
      read => read.phase === 'end' && read.incomplete && read.cwd === primaryProject,
      'standing incomplete provider observation')
    await waitForCatalogApply(clientA, incompleteOffset,
      applied => applied.source === 'invalidation' && applied.issues > 0,
      'standing incomplete catalog apply')
    await waitForPaintedSkills(clientA, '/catalog-primary', {
      visible: ['PRIMARY OLD DESCRIPTION', 'PRIMARY ANCHOR'],
      absent: ['PRIMARY INCOMPLETE EDIT', SKILL_BODY_SENTINEL],
    }, 'standing last-good after the incomplete observation', { from: '/catalog-' })

    const recoveryOffset = catalogLogOffset(clientA)
    const recoveryCut = skillFaultReadCount(faultDir)
    rmSync(join(faultDir, 'incomplete'), { force: true })
    writeSkill(primaryProject, 'catalog-primary', 'PRIMARY RECOVERED DESCRIPTION')
    await waitForSkillFaultRead(faultDir, recoveryCut,
      read => read.phase === 'end' && !read.incomplete && read.cwd === primaryProject,
      'standing complete provider observation')
    await waitForCatalogApply(clientA, recoveryOffset,
      applied => applied.source === 'invalidation' && applied.issues === 0,
      'standing recovered catalog apply')
    await waitForPaintedSkills(clientA, '/catalog-primary', {
      visible: ['PRIMARY RECOVERED DESCRIPTION', 'PRIMARY ANCHOR'],
      absent: ['PRIMARY OLD DESCRIPTION', 'PRIMARY INCOMPLETE EDIT', SKILL_BODY_SENTINEL],
    }, 'standing recovered catalog', { from: '/catalog-primary' })

    // A second real Client switches to the peer Host Workspace through Verify.
    const clientB = await scene.startClient({ label: 'standing-b', cwd: clientLocalProject, home: bHome })
    expect(clientB.ready.sessionOpen).toBe(false)
    // The idle Welcome paints `Checking Host directory:` while the launch
    // directory proof is pending; the composer seat is not a proven empty
    // editor until that first frame settles.
    await waitForConfirmedDirectory(clientB, clientLocalProject, 'standing B first-frame Welcome')
    await openWorkspaceTree(clientB, 'standing B Workspace')
    await addHostDirectory(clientB, basename(peerProject), 'standing B Add directory')
    await closeWorkspaceTree(clientB, 'standing B Add directory')
    await waitForConfirmedDirectory(clientB, peerProject, 'standing B Welcome confirmed peer')
    await waitForPaintedSkills(clientB, '/catalog-', {
      visible: ['PEER DESCRIPTION', 'PEER ANCHOR'],
      absent: ['catalog-primary', 'PRIMARY RECOVERED DESCRIPTION', 'CLIENT LOCAL DECOY', 'CLIENT HOME DECOY', SKILL_BODY_SENTINEL],
    }, 'standing B peer catalog')
    await waitForHostWatch(scene, host, watches => watches >= 2, 'standing two Client watches')
    expect([...await scene.sessionIds()].sort()).toEqual(sessionsBefore)
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    expect((await clientA.waitForSurfaceStatus(SESSIONLESS, 'standing A sessionless')).sessionOpen).toBe(false)
    expect((await clientB.waitForSurfaceStatus(SESSIONLESS, 'standing B sessionless')).sessionOpen).toBe(false)

    // Real filesystem CRUD updates only the owning Workspace, without /reload.
    writeSkill(primaryProject, 'catalog-primary-added', 'PRIMARY ADDED DESCRIPTION')
    await waitForPaintedSkills(clientA, '/catalog-', {
      visible: ['PRIMARY ADDED DESCRIPTION', 'PRIMARY ANCHOR'],
      absent: [SKILL_BODY_SENTINEL],
    }, 'standing A hot addition', { from: '/catalog-primary' })
    writeSkill(primaryProject, 'catalog-primary', 'PRIMARY EDITED DESCRIPTION')
    await waitForPaintedSkills(clientA, '/catalog-primary', {
      visible: ['PRIMARY EDITED DESCRIPTION'],
      absent: ['PRIMARY RECOVERED DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'standing A hot edit', { from: '/catalog-' })
    // B's own peer CRUD AFTER A has added/edited primary rows: this fresh
    // own-target commit is the post-action current-catalog evidence. The
    // notification is unscoped and carries no target; the Client refreshes
    // its current owner. B must still exclude the exact primary identities.
    const peerCommitOffset = catalogLogOffset(clientB)
    writeSkill(peerProject, 'catalog-peer-added', 'PEER ADDED DESCRIPTION')
    await waitForCatalogApply(clientB, peerCommitOffset,
      applied => applied.source === 'invalidation', 'standing B fresh peer catalog commit')
    await waitForPaintedSkills(clientB, '/catalog-', {
      visible: ['PEER ADDED DESCRIPTION', 'PEER DESCRIPTION', 'PEER ANCHOR'],
      absent: ['catalog-primary', 'catalog-primary-added', 'PRIMARY ADDED DESCRIPTION', 'PRIMARY EDITED DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'standing B fresh peer CRUD after the primary edit', { from: '/catalog-' })

    deleteSkill(primaryProject, 'catalog-primary')
    await waitForPaintedSkills(clientA, '/catalog-', {
      visible: ['PRIMARY ANCHOR', 'PRIMARY ADDED DESCRIPTION'],
      absent: ['catalog-primary', 'PRIMARY EDITED DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'standing A hot deletion', { from: '/catalog-primary' })
    await waitForPaintedSkills(clientB, '/catalog-', {
      visible: ['PEER DESCRIPTION', 'PEER ANCHOR'],
      absent: ['catalog-primary', 'catalog-primary-added', 'PRIMARY EDITED DESCRIPTION', 'PRIMARY ADDED DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'standing B unaffected by the primary deletion', { from: '/catalog-' })

    // Same-preset Workspace switch: B changes target to primary while the
    // primary discovery is provably held, so the transition frame cannot be a
    // completed-catalog cache hit.
    const heldCut = skillFaultReadCount(faultDir)
    writeFileSync(join(faultDir, 'slow'), 'slow\n', { mode: 0o600 })
    writeSkill(primaryProject, 'catalog-switch-anchor', 'PRIMARY SWITCH ANCHOR')
    const heldA = await waitForSkillFaultRead(faultDir, heldCut,
      read => read.phase === 'start' && read.held && read.cwd === primaryProject,
      'standing primary held discovery')
    expect(readSkillFaultReads(faultDir).slice(heldCut)
      .some(read => read.phase === 'end' && read.seq === heldA.seq),
    'the held primary discovery already completed').toBe(false)

    const actionCut = skillFaultReadCount(faultDir)
    await openWorkspaceTree(clientB, 'standing B switch Workspace', '/catalog-')
    await addHostDirectory(clientB, basename(primaryProject), 'standing B switch Add directory')
    await closeWorkspaceTree(clientB, 'standing B switch Add directory')
    await waitForConfirmedDirectory(clientB, primaryProject, 'standing B Welcome confirmed primary')
    const heldAfterSwitch = await waitForSkillFaultRead(faultDir, actionCut,
      read => read.phase === 'start' && read.held && read.cwd === primaryProject,
      'standing B target-change held discovery')
    // The global `/` list is paginated; prove the two global commands and the
    // revalidating wrapper with their own active candidate rows instead of a
    // whole-frame substring that can match a hidden page or transcript.
    await waitForPaintedSkills(clientB, '/attach', {
      visible: ['attach'],
      absent: [SKILL_BODY_SENTINEL],
    }, 'standing B transition attach command', { from: '' })
    await waitForPaintedSkills(clientB, '/copy', {
      visible: ['copy'],
      absent: [SKILL_BODY_SENTINEL],
    }, 'standing B transition copy command', { from: '/attach' })
    await waitForPaintedSkills(clientB, '/', {
      visible: ['[skill: revalidating] catalog-peer'],
      absent: ['PEER DESCRIPTION', 'PEER ANCHOR', 'PRIMARY SWITCH ANCHOR', SKILL_BODY_SENTINEL],
    }, 'standing B transition revalidating wrappers', { from: '/copy' })
    expect(existsSync(join(faultDir, 'release-slow')), 'the held discovery was released early').toBe(false)

    const releaseOffset = catalogLogOffset(clientB)
    writeFileSync(join(faultDir, 'release-slow'), 'release\n', { mode: 0o600 })
    await waitForSkillFaultRead(faultDir, actionCut,
      read => read.phase === 'end' && read.seq === heldAfterSwitch.seq
        && !read.incomplete && read.aborted !== true,
      'standing B released primary observation')
    await waitForCatalogApply(clientB, releaseOffset,
      applied => applied.source === 'invalidation' && applied.issues === 0,
      'standing B fresh catalog apply')
    await waitForPaintedSkills(clientB, '/catalog-', {
      visible: ['PRIMARY SWITCH ANCHOR', 'PRIMARY ANCHOR'],
      absent: ['PEER DESCRIPTION', 'PEER ANCHOR', SKILL_BODY_SENTINEL],
    }, 'standing B primary catalog after the switch', { from: '/' })

    expect([...await scene.sessionIds()].sort()).toEqual(sessionsBefore)
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    const statusAfter = await scene.hostStatus(host)
    expect(statusAfter.localHost?.hostPid, 'the Host PID changed').toBe(hostPid)
    expect(statusAfter.localHost?.instanceId, 'the Host instance changed').toBe(hostInstanceId)

    await clientA.exitGracefully('/catalog-')
    expect(clientA.closed, 'standing A did not reach its verified close').toBe(true)
    expect((await clientB.state()).exited, 'the peer Client exited with the first Client').toBe(false)
    expect((await clientB.waitForSurfaceStatus(SESSIONLESS, 'standing B still sessionless after A exited')).transport)
      .toBe('connected')

    // B is already the sole standing Client on the confirmed primary target.
    // Stop injecting held reads before exercising its real carrier replacement.
    // Keep the release file until Scene disposal for any already-admitted read.
    rmSync(join(faultDir, 'slow'), { force: true })
    const beforeDrop = await clientB.waitForSurfaceStatus(
      record => typeof record.generationId === 'number' && SESSIONLESS(record),
      'standing B before carrier loss',
    )
    const dropBoundary = clientRecordsAfter(clientB, 0).length
    await clientB.signal('SIGUSR1')
    const lost = await waitForClientRecordAfter(clientB, dropBoundary,
      record => record.m4b2s === 'surface-status'
        && record.transport !== 'connected' && record.generationId === undefined,
      'standing B lost generation')
    expect(lost.pid).toBe(beforeDrop.pid)
    const reconnected = await waitForClientRecordAfter(clientB, dropBoundary,
      record => record.m4b2s === 'surface-status'
        && SESSIONLESS(record) && typeof record.generationId === 'number'
        && record.generationId !== beforeDrop.generationId,
      'standing B replacement generation')
    expect(reconnected.pid).toBe(beforeDrop.pid)
    expect(reconnected.surfaceRevision).toBe(beforeDrop.surfaceRevision)
    expect(reconnected.host?.hostPid).toBe(beforeDrop.host?.hostPid)
    expect(reconnected.host?.instanceId).toBe(beforeDrop.host?.instanceId)
    await waitForHostWatch(scene, host, watches => watches > 0, 'standing B re-armed watch')
    await waitForPaintedSkills(clientB, '/catalog-switch-anchor', {
      visible: ['PRIMARY SWITCH ANCHOR'],
      absent: [SKILL_BODY_SENTINEL],
    }, 'standing B re-armed baseline', { from: '/catalog-' })
    writeSkill(primaryProject, 'catalog-switch-anchor', 'PRIMARY AFTER CARRIER')
    await waitForPaintedSkills(clientB, '/catalog-switch-anchor', {
      visible: ['PRIMARY AFTER CARRIER'],
      absent: ['PRIMARY SWITCH ANCHOR', SKILL_BODY_SENTINEL],
    }, 'standing B hot update after carrier loss', { from: '/catalog-switch-anchor' })
    await clientB.exitGracefully('/catalog-switch-anchor')
    expect(clientB.closed).toBe(true)
    await waitForHostWatch(scene, host, watches => watches === 0, 'standing Host watches after recovered B exits')
    expect([...await scene.sessionIds()].sort()).toEqual(sessionsBefore)
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)

    // An abrupt business death cannot run the Client disposer. The Host must
    // retire that subscription before any replacement is admitted.
    const crash = await scene.startClient({
      label: 'standing-crash',
      cwd: primaryProject,
      home: clientHome(scene, 'standing-crash'),
      terminal: 'business-kill',
    })
    expect(crash.ready.sessionOpen).toBe(false)
    expect(crash.ready.businessPid).toBeTypeOf('number')
    await waitForPaintedSkills(crash, '/catalog-switch-anchor', {
      visible: ['PRIMARY AFTER CARRIER'],
      absent: ['PRIMARY SWITCH ANCHOR', SKILL_BODY_SENTINEL],
    }, 'standing crash Client standing read')
    await waitForHostWatch(scene, host, watches => watches > 0, 'standing crash Client watch')
    const killed = await crash.killBusiness()
    expect(killed.pid).toBe(crash.ready.businessPid)
    expect(killed.birth).toBeTypeOf('string')
    const crashExit = await crash.waitForExit(60_000)
    expect(crashExit.signal === 'SIGKILL' || crashExit.code === 137).toBe(true)
    const crashClosed = await crash.close()
    expect(crashClosed.code === null && crashClosed.signal === 'SIGKILL' || crashClosed.code === 137).toBe(true)
    expect(crash.closed).toBe(true)
    expect(await waitForHostWatch(scene, host, watches => watches === 0,
      'standing Host watches after crash')).toBe(0)
    const afterCrash = await scene.hostStatus(host)
    expect(afterCrash.localHost?.hostPid).toBe(hostPid)
    expect(afterCrash.localHost?.instanceId).toBe(hostInstanceId)
    expect([...await scene.sessionIds()].sort()).toEqual(sessionsBefore)
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)

    const replacement = await scene.startClient({
      label: 'standing-replacement',
      cwd: primaryProject,
      home: clientHome(scene, 'standing-replacement'),
    })
    expect(replacement.ready.sessionOpen).toBe(false)
    expect(replacement.ready.businessPid).not.toBe(crash.ready.businessPid)
    await waitForHostWatch(scene, host, watches => watches > 0, 'standing replacement Host watch')
    await waitForPaintedSkills(replacement, '/catalog-switch-anchor', {
      visible: ['PRIMARY AFTER CARRIER'],
      absent: ['PRIMARY SWITCH ANCHOR', SKILL_BODY_SENTINEL],
    }, 'standing replacement baseline')
    writeSkill(primaryProject, 'catalog-switch-anchor', 'PRIMARY AFTER REPLACEMENT')
    await waitForPaintedSkills(replacement, '/catalog-switch-anchor', {
      visible: ['PRIMARY AFTER REPLACEMENT'],
      absent: ['PRIMARY AFTER CARRIER', SKILL_BODY_SENTINEL],
    }, 'standing hot update after replacement', { from: '/catalog-switch-anchor' })
    await replacement.exitGracefully('/catalog-switch-anchor')
    await waitForHostWatch(scene, host, watches => watches === 0, 'standing Host watches after replacement exit')
    expect([...await scene.sessionIds()].sort()).toEqual(sessionsBefore)
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    const hostAfter = await scene.hostStatus(host)
    expect(hostAfter.localHost?.hostPid, 'a Client exit replaced the Host').toBe(hostPid)
    expect(hostAfter.localHost?.instanceId, 'a Client exit replaced the Host instance').toBe(hostInstanceId)
    await scene.stopHost(host)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    await disposeScene(scene, primaryError, 'standing skill catalog')
  }
})

test('updates the exact live Session catalog on two Clients during held work', async () => {
  const scene = await createSplitProcessScene()
  let primaryError: unknown
  try {
    const rawHostHome = scene.installation.base.env.HOME
    expect(rawHostHome, 'the Scene installation must expose its isolated Host HOME').toBeTypeOf('string')
    const hostHome = realpathSync(rawHostHome!)
    const liveRoot = makeProjectRoot(join(hostHome, 'skills-workspace-live'))
    const otherRoot = makeProjectRoot(join(hostHome, 'skills-workspace-other'))
    writeSkill(liveRoot, 'catalog-live', 'LIVE OLD DESCRIPTION')
    writeSkill(liveRoot, 'catalog-live-anchor', 'LIVE ANCHOR')
    writeSkill(otherRoot, 'catalog-other', 'OTHER WORKSPACE DESCRIPTION')

    const aHome = clientHome(scene, 'live-a')
    const bHome = clientHome(scene, 'live-b')
    const bCwd = makeProjectRoot(join(scene.workDir, 'clients', 'live-b', 'cwd'))

    const host = await scene.startHost({ scenario: 'long-turn' })
    const hostPid = host.ready.localHost?.hostPid
    const hostInstanceId = host.ready.localHost?.instanceId
    const sessionsBefore = [...await scene.sessionIds()].sort()
    const logCountBefore = scene.hostSessionLogCount()

    const clientA = await scene.startClient({ label: 'live-a', cwd: liveRoot, home: aHome })
    expect(clientA.ready.sessionOpen).toBe(false)
    await waitForPaintedSkills(clientA, '/catalog-live', {
      visible: ['LIVE OLD DESCRIPTION', 'LIVE ANCHOR'],
      absent: ['OTHER WORKSPACE DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'live A sessionless standing catalog')

    // The first real prompt creates the canonical live Session and holds its
    // Turn; the workspace is the confirmed launch directory itself.
    const initialPrompt = 'live skills initial prompt'
    const workBoundary = fixtureHelpers.readC1WorkEvents(host.workloadRoot!).length
    await submitLine(clientA, initialPrompt, 'live A initial prompt', '/catalog-live')
    const sessionId = await scene.waitForNewSessionId(new Set(sessionsBefore), 'live Session creation')
    await waitForFrame(clientA, frame => frame.includes('long-turn started'), 'live A held Turn painted', 120_000)
    const header = await scene.waitForHostSessionHeader(sessionId, 'live Session durable header')
    expect((header as Record<string, any>).cwd, 'the live Session cwd is not the launch directory').toBe(liveRoot)
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId && event.attempt === 1,
      'live initial Turn held')
    expect(existsSync(holdPath(host)), 'the initial held Turn was released before it ran').toBe(false)
    releaseHold(host)
    await waitForFrame(clientA, frame => frame.includes('long-turn answer 1'), 'live initial answer painted')
    const turnStart = (scene.sessionEvents(sessionId) ?? []).find(event => event.type === 'turn/start')
    expect(turnStart, 'the live Session has no durable turn/start').toBeDefined()
    const firstTurn = turnStart!.data?.turn
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'turn/end' && event.data?.turn === firstTurn && event.data?.reason?.kind === 'completed',
      'live initial Turn completed')
    expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).slice(workBoundary)
      .some(event => event.kind === 'long-turn-released' && event.sessionId === sessionId)).toBe(true)

    // One second Client attaches to the SAME committed Session.
    const clientB = await scene.startClient({ label: 'live-b', cwd: bCwd, home: bHome, sessionId })
    expect(clientB.ready.openSessionId, 'live B did not attach to the live Session').toBe(sessionId)
    await clientA.waitForSurfaceStatus(LIVE_ON(sessionId), 'live A attached to its Session')
    await clientB.waitForSurfaceStatus(LIVE_ON(sessionId), 'live B attached to the same Session')
    await waitForPaintedSkills(clientA, '/catalog-live', {
      visible: ['LIVE OLD DESCRIPTION', 'LIVE ANCHOR'],
      absent: ['OTHER WORKSPACE DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'live A Session catalog')
    await waitForPaintedSkills(clientB, '/catalog-live', {
      visible: ['LIVE OLD DESCRIPTION', 'LIVE ANCHOR'],
      absent: ['OTHER WORKSPACE DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'live B Session catalog')

    // Add directory from the LIVE Session Workspace: the current Session and
    // its live catalog must stay the owner.
    const sessionIdsBeforeAdd = [...await scene.sessionIds()].sort()
    await openWorkspaceTree(clientA, 'live A Workspace', '/catalog-live')
    await addHostDirectory(clientA, basename(otherRoot), 'live A Add directory')
    await closeWorkspaceTree(clientA, 'live A Add directory')
    await waitForPaintedSkills(clientA, '/catalog-live', {
      visible: ['LIVE OLD DESCRIPTION', 'LIVE ANCHOR'],
      absent: ['OTHER WORKSPACE DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'live A catalog after the live Add directory')
    expect((await clientA.waitForSurfaceStatus(LIVE_ON(sessionId), 'live A owner after Add directory')).openSessionId)
      .toBe(sessionId)
    expect((await clientB.waitForSurfaceStatus(LIVE_ON(sessionId), 'live B owner after Add directory')).openSessionId)
      .toBe(sessionId)
    expect([...await scene.sessionIds()].sort()).toEqual(sessionIdsBeforeAdd)

    // Both live views follow real add/edit/delete on the Session workspace.
    writeSkill(liveRoot, 'catalog-live-added', 'LIVE ADDED DESCRIPTION')
    await waitForPaintedSkills(clientA, '/catalog-live-added', {
      visible: ['LIVE ADDED DESCRIPTION'],
      absent: [SKILL_BODY_SENTINEL],
    }, 'live A hot addition', { from: '/catalog-live' })
    await waitForPaintedSkills(clientB, '/catalog-live-added', {
      visible: ['LIVE ADDED DESCRIPTION'],
      absent: [SKILL_BODY_SENTINEL],
    }, 'live B hot addition', { from: '/catalog-live' })

    writeSkill(liveRoot, 'catalog-live', 'LIVE EDITED DESCRIPTION')
    for (const [client, label] of [[clientA, 'live A'], [clientB, 'live B']] as const) {
      await waitForPaintedSkills(client, '/catalog-live', {
        visible: ['LIVE EDITED DESCRIPTION', 'LIVE ANCHOR'],
        absent: ['LIVE OLD DESCRIPTION', SKILL_BODY_SENTINEL],
      }, `${label} hot edit`, { from: '/catalog-live-added' })
    }

    deleteSkill(liveRoot, 'catalog-live')
    for (const [client, label] of [[clientA, 'live A'], [clientB, 'live B']] as const) {
      await waitForPaintedSkills(client, '/catalog-live', {
        visible: ['LIVE ANCHOR'],
        absent: ['catalog-live', 'LIVE EDITED DESCRIPTION', SKILL_BODY_SENTINEL],
      }, `${label} hot deletion`, { from: '/catalog-live' })
    }

    // Both human sinks of the SAME installed catalog: the leading slash command
    // and the inline `/name` lexicon. Neither draft is submitted.
    await waitForPaintedSkills(clientA, '/catalog-live-anchor', {
      visible: ['LIVE ANCHOR'],
      absent: [SKILL_BODY_SENTINEL],
    }, 'live A leading slash completion', { from: '/catalog-live' })
    await waitForPaintedSkills(clientA, 'please /catalog-live-anchor', {
      visible: ['LIVE ANCHOR'],
      absent: [SKILL_BODY_SENTINEL],
    }, 'live A inline skill lexicon', { from: '/catalog-live-anchor' })
    await clearComposer(clientA, 'please /catalog-live-anchor', { label: 'live A after the human sinks' })

    // A SECOND real held Turn on the same Session: the catalog changes while
    // the Turn is provably still running and must not cancel or replay it.
    rmSync(holdPath(host), { force: true })
    expect(existsSync(holdPath(host)), 'the old held barrier still exists before the second Turn').toBe(false)
    const secondPrompt = 'live skills second held prompt'
    const secondBoundary = (scene.sessionEvents(sessionId) ?? []).length
    await submitLine(clientB, secondPrompt, 'live B second prompt', '/catalog-live')
    const secondHeld = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId && event.attempt === 2,
      'live second Turn held')
    expect(secondHeld.attempt, 'the second Turn is not the same Session attempt').toBe(2)
    const secondStart = await scene.waitForSessionEvent(sessionId, secondBoundary,
      event => event.type === 'turn/start', 'live second turn/start')
    const secondTurn = secondStart.data?.turn
    expect(secondTurn, 'the second Turn has no numeric identity').toBeTypeOf('number')
    await clientA.waitForSurfaceStatus(LIVE_ON(sessionId), 'live A still owns the Session during the second Turn')
    await clientB.waitForSurfaceStatus(LIVE_ON(sessionId), 'live B still owns the Session during the second Turn')
    expect(existsSync(holdPath(host)), 'the second held Turn was released early').toBe(false)

    const runningDescription = 'LIVE UPDATED WHILE RUNNING'
    writeSkill(liveRoot, 'catalog-live-anchor', runningDescription)
    for (const [client, label] of [[clientA, 'live A'], [clientB, 'live B']] as const) {
      await waitForPaintedSkills(client, '/catalog-live-anchor', {
        visible: [runningDescription],
        absent: ['LIVE ANCHOR', SKILL_BODY_SENTINEL],
      }, `${label} hot update during the running Turn`, { busy: true, from: '' })
    }
    const runningEvents = scene.sessionEvents(sessionId) ?? []
    expect(runningEvents.slice(secondBoundary).some(event =>
      event.type === 'turn/end' && event.data?.turn === secondTurn),
    'the catalog invalidation settled the running Turn').toBe(false)
    expect(existsSync(holdPath(host)), 'the running Turn was released before the barrier').toBe(false)

    await clearComposer(clientA, '/catalog-live-anchor', { label: 'live A busy draft before release', busy: true })
    await clearComposer(clientB, '/catalog-live-anchor', { label: 'live B busy draft before release', busy: true })
    releaseHold(host)
    await scene.waitForSessionEvent(sessionId, secondBoundary,
      event => event.type === 'turn/end' && event.data?.turn === secondTurn && event.data?.reason?.kind === 'completed',
      'live second Turn completed')
    await waitForFrame(clientA, frame => frame.includes('long-turn answer 2'), 'live A second answer')
    await waitForFrame(clientB, frame => frame.includes('long-turn answer 2'), 'live B second answer')

    const durable = scene.sessionEvents(sessionId) ?? []
    expect(durable.filter(event => event.type === 'user/message'
      && messageText(event.data) === secondPrompt),
    'the second prompt was replayed').toHaveLength(1)
    expect(durable.slice(secondBoundary).some(event =>
      event.type === 'user/message' && messageText(event.data) === secondPrompt
      && event.data?.source?.kind !== 'user'),
    'the second prompt was not human-authored').toBe(false)
    for (const client of [clientA, clientB]) {
      const status = await client.waitForSurfaceStatus(LIVE_ON(sessionId), 'live owner after the released Turn')
      expect(status.pid, 'a Turn replacement changed the Client PID').toBe(client.ready.businessPid)
    }
    const hostAfter = await scene.hostStatus(host)
    expect(hostAfter.localHost?.hostPid, 'the Host PID changed during the live journey').toBe(hostPid)
    expect(hostAfter.localHost?.instanceId, 'the Host instance changed during the live journey').toBe(hostInstanceId)
    expect([...await scene.sessionIds()].sort()).toEqual([sessionId])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore + 1)

    await clientA.exitGracefully()
    await clientB.exitGracefully()
    await waitForHostWatch(scene, host, watches => watches === 0, 'live Host watches after both exits')
    await scene.stopHost(host)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    await disposeScene(scene, primaryError, 'live skill catalog')
  }
})
