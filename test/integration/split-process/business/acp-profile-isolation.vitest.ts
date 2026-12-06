/**
 * Split-process business anchor: ACP profile isolation.
 *
 * Two real Scenes own separate private Homes/Profiles/scopes/seats. Each one
 * controls only its own Host, endpoint and persisted next-start preference; a
 * stopped Scene's preference applies to its own next cold generation without
 * touching the other live Scene. Each Host also creates and serves its own real
 * Session: the other Profile's exact id is the standard not-found class rather
 * than a borrowed root.
 */

import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type QualificationClientHandle,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { makeProjectRoot } from '../../../support/split-process-skills-ui.ts'
import { AcpRawPeer } from '../../../support/split-acp-client.ts'

function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.map(part => typeof (part as Record<string, any>)?.text === 'string'
    ? String((part as Record<string, any>).text) : '').join('')
}

function userText(event: { data?: Record<string, any> } | undefined): string {
  return contentText(event?.data?.content)
}

function endpointPath(scene: SplitProcessScene): string {
  return process.platform === 'darwin'
    ? join('/private/tmp', `dpt-${String(process.getuid?.())}-${scene.scope.scopeId.slice(0, 40)}`, 'acp.sock')
    : join(scene.scopeDir, 'acp.sock')
}

async function waitForGone(path: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (!existsSync(path)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: path is still present: ${path}`)
    await sleep(50)
  }
}

async function waitForPresent(path: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (existsSync(path)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: path never appeared: ${path}`)
    await sleep(50)
  }
}

async function openRaw(scene: SplitProcessScene, host: SplitProcessHostHandle): Promise<AcpRawPeer> {
  const peer = new AcpRawPeer(await scene.openAcpRaw(host))
  const initialized = await peer.initialize()
  expect(initialized.result?.protocolVersion, 'initialize answers protocolVersion 1').toBe(1)
  return peer
}

test('two independent Scenes keep their own ACP listener, preference and cold generation', async () => {
  const sceneA = await createSplitProcessScene()
  let sceneB: SplitProcessScene | undefined
  let primary: unknown
  const peers: Array<{ scene: SplitProcessScene; peer: QualificationClientHandle }> = []
  try {
    sceneB = await createSplitProcessScene()
    const hostA = await sceneA.startHost({ scenario: 'acp-interaction' })
    const hostB = await sceneB.startHost({ scenario: 'acp-interaction' })
    const hostABefore = await sceneA.hostStatus(hostA)
    const peerA = (await sceneA.startQualificationClients({ mode: 'peer-acp' }))[0]!
    const peerB = (await sceneB.startQualificationClients({ mode: 'peer-acp' }))[0]!
    peers.push({ scene: sceneA, peer: peerA }, { scene: sceneB, peer: peerB })

    expect(sceneA.scope.scopeId, 'the two Scenes own distinct scopes').not.toBe(sceneB.scope.scopeId)
    const endpointA = endpointPath(sceneA)
    const endpointB = endpointPath(sceneB)
    expect(existsSync(endpointA), 'Scene A binds nothing by default').toBe(false)
    expect(existsSync(endpointB), 'Scene B binds nothing by default').toBe(false)

    const preferenceA = await sceneA.acpAutoStart(peerA)
    const preferenceB = await sceneB.acpAutoStart(peerB)
    expect(preferenceA, 'Scene A default preference').toMatchObject({ ok: true, autoStart: false, userOverridden: false })
    expect(preferenceB, 'Scene B default preference').toMatchObject({ ok: true, autoStart: false, userOverridden: false })

    // A enables only A.
    expect(await sceneA.acpAccess(peerA, true), 'Scene A runtime enable').toMatchObject({ ok: true, status: 'enabled' })
    await waitForPresent(endpointA, 'Scene A endpoint')
    expect(existsSync(endpointB), 'enabling A never binds B').toBe(false)
    const rawA = await openRaw(sceneA, hostA)

    // B enables only B.
    expect(await sceneB.acpAccess(peerB, true), 'Scene B runtime enable').toMatchObject({ ok: true, status: 'enabled' })
    await waitForPresent(endpointB, 'Scene B endpoint')
    const rawB = await openRaw(sceneB, hostB)
    const inodeA = lstatSync(endpointA)
    const inodeB = lstatSync(endpointB)
    expect(inodeA.isSocket() && inodeB.isSocket(), 'both endpoints are real sockets').toBe(true)
    expect(inodeA.ino, 'the two listener endpoints are distinct live inodes').not.toBe(inodeB.ino)

    // Each real Host creates its own Session through the official wire; the
    // owning Profile really serves its own prompt while the other Profile's
    // exact id is the standard not-found class, never a borrowed root.
    const workspaceA = makeProjectRoot(join(sceneA.workDir, 'foreign-main-cwd'))
    const workspaceB = makeProjectRoot(join(sceneB.workDir, 'foreign-own-cwd'))
    const createdA = await rawA.request('session/new', { cwd: workspaceA, mcpServers: [] })
    expect(createdA.error, 'Scene A session/new has no wire error').toBeUndefined()
    const sessionA = String(createdA.result?.sessionId)
    expect(sessionA.length, 'Scene A created a real Session identity').toBeGreaterThan(0)
    const createdB = await rawB.request('session/new', { cwd: workspaceB, mcpServers: [] })
    expect(createdB.error, 'Scene B session/new has no wire error').toBeUndefined()
    const sessionB = String(createdB.result?.sessionId)
    expect(sessionB.length, 'Scene B created a real Session identity').toBeGreaterThan(0)
    expect(sessionA, 'the two real Hosts issued distinct Session identities').not.toBe(sessionB)
    const headerA = await sceneA.waitForHostSessionHeader(sessionA, 'Scene A own Session header')
    const headerB = await sceneB.waitForHostSessionHeader(sessionB, 'Scene B own Session header')

    const foreignResume = await rawA.request('session/resume', {
      sessionId: sessionB,
      cwd: workspaceA,
      mcpServers: [],
    })
    expect(foreignResume.result, 'the foreign Session resume has no result').toBeUndefined()
    expect(foreignResume.error?.code, 'the foreign Session resume is the standard ACP not-active class').toBe(-32002)
    expect(foreignResume.error?.data?.code, 'the foreign Session keeps the not-found business code')
      .toBe('LOCAL_ACP_VIEW_SESSION_NOT_FOUND')
    expect(foreignResume.error?.data?.sessionId, 'the requested foreign Session id is preserved').toBe(sessionB)
    expect(await sceneA.waitForHostSessionHeader(sessionA, 'Scene A header after the foreign refusal')).toEqual(headerA)
    expect((await sceneA.sessionIds()).includes(sessionB), 'Scene A created the foreign Session').toBe(false)
    const hostAAfter = await sceneA.hostStatus(hostA)
    expect(hostAAfter.localHost?.hostPid, 'the foreign refusal keeps the same Host PID').toBe(hostABefore.localHost?.hostPid)
    expect(hostAAfter.localHost?.instanceId, 'the foreign refusal keeps the same Host instance')
      .toBe(hostABefore.localHost?.instanceId)

    const promptBoundary = sceneB.sessionEvents(sessionB)?.length ?? 0
    const promptResponse = await rawB.request('session/prompt', {
      sessionId: sessionB,
      prompt: [{ type: 'text', text: 'c1-scene-seed foreign-x-prompt' }],
    }, 120_000)
    expect(promptResponse.error, 'the owning Scene prompt has no wire error').toBeUndefined()
    expect(promptResponse.result?.stopReason, 'the owning Scene answers its own prompt').toBe('end_turn')
    const promptUser = await sceneB.waitForSessionEvent(sessionB, promptBoundary,
      event => event.type === 'user/message' && userText(event).includes('c1-scene-seed foreign-x-prompt'),
      'the owning Scene recorded its exact user/message')
    const promptEvents = sceneB.sessionEvents(sessionB) ?? []
    const promptUserIndex = promptEvents.findIndex(event => event.type === 'user/message'
      && event.data?.id === promptUser.data?.id)
    expect(promptUserIndex, 'the owning Scene user/message is durable').toBeGreaterThanOrEqual(0)
    const turnStart = promptEvents.slice(0, promptUserIndex).findLast(event => event.type === 'turn/start')
    const turn = turnStart?.data?.turn
    expect(turn, 'the owning Scene opened the prompt Turn').toBeTypeOf('number')
    const promptEnd = await sceneB.waitForSessionEvent(sessionB, promptUserIndex,
      event => event.type === 'turn/end' && event.data?.turn === turn, 'the owning Scene Turn end')
    expect(promptEnd.data?.reason?.kind, 'the owning Scene Turn completed').toBe('completed')
    const promptAnswer = await sceneB.waitForSessionEvent(sessionB, promptUserIndex,
      event => event.type === 'assistant/message' && contentText(event.data?.message?.content).includes('c1-scene-seed answer'),
      'the owning Scene committed its answer')
    expect(promptAnswer.data?.turn, 'the owning Scene answer belongs to its exact Turn').toBe(turn)
    expect(await sceneB.waitForHostSessionHeader(sessionB, 'Scene B header after its own prompt')).toEqual(headerB)

    for (const [raw, sessionId, label] of [
      [rawA, sessionA, 'Scene A'],
      [rawB, sessionB, 'Scene B'],
    ] as const) {
      const closed = await raw.request('session/close', { sessionId })
      expect(closed.error, `${label} Session close has no wire error`).toBeUndefined()
      expect(closed.result, `${label} Session close is the standard empty object`).toEqual({})
    }
    await rawA.close()
    await rawB.close()

    // A persists the NEXT-start preference; B stays at its own default. Neither
    // write changes a running listener.
    const savedA = await sceneA.acpAutoStart(peerA, true)
    expect(savedA, 'Scene A writes On through the official Settings wire').toMatchObject({
      ok: true,
      autoStart: true,
      userOverridden: true,
      readBack: true,
    })
    expect(await sceneB.acpAutoStart(peerB), 'Scene B still reports its own default').toMatchObject({
      ok: true,
      autoStart: false,
      userOverridden: false,
    })
    expect((await sceneA.acpAccess(peerA)).status, 'the preference write leaves A runtime enabled').toBe('enabled')
    expect((await sceneB.acpAccess(peerB)).status, 'B stayed enabled through A preference write').toBe('enabled')

    // Stop A; B keeps serving the same Host and its own preference.
    expect(await sceneA.acpAccess(peerA, false), 'Scene A runtime disable').toMatchObject({ ok: true, status: 'disabled' })
    await waitForGone(endpointA, 'Scene A endpoint after disable')
    await sceneA.finishEntry(peerA)
    peers.splice(peers.findIndex(entry => entry.peer === peerA), 1)
    await sceneA.stopHost(hostA)
    expect((await sceneB.acpAccess(peerB)).status, 'B remains enabled after A stops').toBe('enabled')
    const rawBAfterA = await openRaw(sceneB, hostB)
    await rawBAfterA.close()
    expect(await sceneB.acpAutoStart(peerB), 'B preference unchanged after A stops').toMatchObject({
      autoStart: false,
      userOverridden: false,
    })

    // A's next explicit cold generation applies its own On preference and binds
    // before Ready, while B remains the same live serving generation.
    const coldA = await sceneA.startHost()
    await waitForPresent(endpointA, 'Scene A cold endpoint from the On preference')
    const coldRawA = await openRaw(sceneA, coldA)
    await coldRawA.close()
    expect((await sceneB.acpAccess(peerB)).status, 'B is unaffected by A cold start').toBe('enabled')

    // B's next cold generation applies its own Off default and binds nothing;
    // A's cold generation keeps serving.
    expect(await sceneB.acpAccess(peerB, false), 'Scene B runtime disable').toMatchObject({ ok: true, status: 'disabled' })
    await sceneB.finishEntry(peerB)
    peers.splice(peers.findIndex(entry => entry.peer === peerB), 1)
    await sceneB.stopHost(hostB)
    await waitForGone(endpointB, 'Scene B endpoint after stop')
    const coldB = await sceneB.startHost()
    expect(existsSync(endpointB), 'B cold Off binds no endpoint').toBe(false)
    const coldRawAAgain = await openRaw(sceneA, coldA)
    await coldRawAAgain.close()
    await sceneB.stopHost(coldB)
    await sceneA.stopHost(coldA)
    await sceneA.assertEntrySeatsFree()
    await sceneB.assertEntrySeatsFree()
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const entry of peers) {
      try { await entry.scene.finishEntry(entry.peer) } catch { /* the owning Scene backstop */ }
    }
    const results = await Promise.allSettled([
      sceneA.dispose(),
      ...(sceneB === undefined ? [] : [sceneB.dispose()]),
    ])
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError([...(primary === undefined ? [] : [primary]), ...failures.map(failure => failure.reason)],
        'ACP profile isolation: test failure and Scene cleanup failure')
    }
  }
})
