import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { test } from 'vitest'

import { createUpgradeScene, type UpgradeScene } from '../../support/split-upgrade-fixture.ts'
import {
  RELOAD_NOTICE,
  assertHostArtifactsKept,
  assertNoHandoffRequested,
  assertPeerSurfaceKept,
  assertReexecRecordOrder,
  c1WorkHadRelease,
  hostArtifacts,
  hostSessionEvents,
  latestSurfaceStatus,
  recordIndex,
  sessionLogFiles,
  turnEndCount,
  userPromptCount,
  waitForAcceptedHandoff,
  waitForC1Event,
  waitForClientClosed,
  waitForClearedComposer,
  waitForHostSessionEventAfter,
  waitForPaintedText,
  waitForPidGone,
  waitForReloadNotice,
  waitForReplacement,
  waitForSurfaceSession,
  writeMinimalPng,
} from './reload-observation.ts'

const ZERO_OWNERS = { typert: 0, connection: 0, remote: 0, fileUpload: 0, sessions: 0, jobs: 0 }

/** The installed candidate's REQUIRED local protocol, read from its real
 *  artifact (the entry's LOCAL_PROTOCOL import), never from the handoff result.
 *  This fixes the expected old/new pairing BEFORE the command under test. */
async function installedLocalProtocol(packageRoot: string): Promise<string> {
  const entry = join(packageRoot, 'dist', 'local-host.mjs')
  const text = await readFile(entry, 'utf8')
  const imports = /import\s*\{([^}]*)\}\s*from\s*"(\.\/[^"]+)"/gu
  for (const match of text.matchAll(imports)) {
    if (!/LOCAL_PROTOCOL/u.test(match[1]!)) continue
    const imported = /([A-Za-z_$][\w$]*)\s+as\s+LOCAL_PROTOCOL/u.exec(match[1]!)?.[1]
    if (imported === undefined) continue
    const module = await import(pathToFileURL(join(packageRoot, 'dist', match[2]!)).href) as Record<string, unknown>
    const protocol = module[imported]
    if (typeof protocol === 'string' && /^dsh-pi-tui\/local\/\d+$/u.test(protocol)) return protocol
  }
  throw new Error(`the installed package ${packageRoot} does not declare a local protocol`)
}

async function runScene(run: (scene: UpgradeScene) => Promise<void>): Promise<void> {
  let scene: UpgradeScene | undefined
  let primary: unknown
  try {
    // The default selected A7 pair uses different versions. A genuinely
    // compatible local/3 pair shares SemVer, so this one explicit input
    // selection opts that selected run into the existing compatibility policy;
    // it does not change the default project or pair admission.
    scene = await createUpgradeScene({
      policy: process.env.SPLIT_VITEST_UPGRADE_POLICY === 'compatibility' ? 'compatibility' : 'default',
    })
    await run(scene)
  } catch (error) {
    primary = error
  } finally {
    if (scene !== undefined) {
      try {
        await scene.dispose()
      } catch (cleanupError) {
        if (primary !== undefined) {
          throw new AggregateError([primary, cleanupError], 'client-reload failed and its Scene cleanup also failed')
        }
        throw cleanupError
      }
    }
  }
  if (primary !== undefined) throw primary
}

test('the production /reload-client command keeps the peer Session and held Turn while replacing only the requested Client', async () => {
  await runScene(async current => {
    const oldSide = await current.installOldSideBySide()
    assert.notEqual(oldSide.buildId, '', 'the side-old build has no production buildId')

    const host = await current.startHost({ source: 'side-old', scenario: 'long-turn' })
    assert.equal(host.buildId, oldSide.buildId, 'the old Host did not run the side-old build')
    const artifactsBefore = await hostArtifacts(current, host)
    const hostIdentity = artifactsBefore.identity

    const holdPrompt = 'reload-client-held-turn'
    const clientA = await current.startClient({ source: 'side-old', label: 'reload-a' })
    const aPid = (await clientA.businessPid())!
    assert.ok(Number.isInteger(aPid), 'Client A has no real business PID')
    await clientA.submit(holdPrompt)
    await waitForPaintedText(clientA, holdPrompt, 'Client A painted its admitted prompt')
    const sessionId = (await waitForSurfaceSession(clientA, 'Client A opened the Session')).openSessionId

    const held = await waitForC1Event(
      host.workRoot,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      'Client A held the long Turn',
    )
    assert.equal(held.agentStatus, 'running', 'the held Host Turn is not running')
    assert.equal(turnEndCount(current, sessionId), 0, 'the held Turn settled before the reload')

    // The manually requested build is already the running build.
    let boundary = recordIndex(clientA)
    let baselineFrame = await clientA.text()
    await clientA.submit('/reload-client')
    await waitForReloadNotice(clientA, RELOAD_NOTICE.alreadyCurrent, 'Client A already-current refusal', boundary, { baselineFrame })
    assertNoHandoffRequested(clientA, boundary, 'Client A already-current refusal')
    assert.equal(await clientA.isAlive(), true, 'the already-current refusal killed Client A')
    await assertHostArtifactsKept(current, host, artifactsBefore, 'already-current refusal')
    assert.equal(c1WorkHadRelease(host.workRoot), false, 'the already-current refusal released the held Turn')

    // A staged, unreferenced image must block the same command without a stop.
    const imagePath = join(current.workRoot, 'staged-reload-attachment.png')
    writeMinimalPng(imagePath)
    await clientA.submit(`/image ${imagePath}`)
    await waitForPaintedText(clientA, 'attached [image', 'Client A staged the image')
    await clientA.terminal.write('\x7f'.repeat(200))
    await waitForClearedComposer(clientA, '[image #', 'Client A cleared the composer placeholder')
    boundary = recordIndex(clientA)
    baselineFrame = await clientA.text()
    await clientA.submit('/reload-client')
    await waitForReloadNotice(clientA, RELOAD_NOTICE.attachments, 'Client A attachment refusal', boundary, { baselineFrame })
    assertNoHandoffRequested(clientA, boundary, 'Client A attachment refusal')
    assert.equal(await clientA.isAlive(), true, 'the attachment refusal killed Client A')
    await assertHostArtifactsKept(current, host, artifactsBefore, 'attachment refusal')
    assert.equal(c1WorkHadRelease(host.workRoot), false, 'the attachment refusal released the held Turn')

    // End the Client that owned the staged image, then attach two fresh
    // old-build Clients to the SAME Host Session.
    await clientA.close()
    await waitForPidGone(aPid, 'Client A closed')
    assert.equal(turnEndCount(current, sessionId), 0, 'the held Turn settled while Client A closed')

    const clientA2 = await current.startClient({ source: 'side-old', label: 'reload-a2', sessionId })
    const clientB = await current.startClient({ source: 'side-old', label: 'reload-b', sessionId })
    await waitForPaintedText(clientA2, holdPrompt, 'Client A2 painted the original prompt')
    await waitForPaintedText(clientB, holdPrompt, 'Client B painted the original prompt')
    const a2Pid = (await clientA2.businessPid())!
    const bPid = (await clientB.businessPid())!
    assert.notEqual(a2Pid, bPid, 'the two old-build Clients reused one business PID')
    const peerBoundary = latestSurfaceStatus(clientB)
    assert.ok(peerBoundary !== undefined, 'Client B published no surface-status boundary')
    const peerIndex = recordIndex(clientB)
    const sessionLogsBeforeReload = sessionLogFiles(current)

    // The live old Host survives the official profile upgrade; the side-old
    // payload remains the running old build.
    const newProfile = await current.installNewProfileForReload()
    const oldProtocol = await installedLocalProtocol(oldSide.packageRoot)
    const newProtocol = await installedLocalProtocol(newProfile.packageRoot)
    const compatiblePair = oldProtocol === newProtocol
    assert.equal(newProfile.version, current.pair.new.version, 'the for-reload profile has the wrong version')
    assert.notEqual(newProfile.buildId, oldSide.buildId, 'the for-reload profile did not change the buildId')
    assert.equal(await clientA2.isAlive(), true, 'Client A2 died during the profile upgrade')
    assert.equal(await clientB.isAlive(), true, 'Client B died during the profile upgrade')
    await assertHostArtifactsKept(current, host, artifactsBefore, 'profile upgrade')

    boundary = recordIndex(clientA2)
    await clientA2.submit('/reload-client')
    const requested = await waitForAcceptedHandoff(clientA2, a2Pid, 'Client A2 production reload', boundary)
    assert.equal(requested.source, 'manual', 'the production command did not name the manual source')
    assert.equal(requested.targetBuildId, newProfile.buildId, 'the production command resolved another target build')
    assert.equal(requested.targetBundleVersion, newProfile.version, 'the production command resolved another bundle version')
    assert.equal(requested.sessionId, sessionId, 'the production command captured another Session')
    assert.equal(requested.expectedHostInstanceId, hostIdentity.instanceId, 'the production command captured another Host')

    const closed = await waitForClientClosed(clientA2, a2Pid, 'Client A2 released its old resources')
    assert.deepEqual(closed.owners, ZERO_OWNERS, 'Client A2 did not release every owned Client resource')
    assert.equal(closed.sessionOpen, false, 'Client A2 still reported its old Session open')
    assert.equal(closed.surfaceMounted, false, 'Client A2 still reported its old surface mounted')

    const replacementStart = await clientA2.waitForRecord(
      record => record.m4a0 === 'client-started' && record.pid !== a2Pid,
      'Client A2 replacement started',
      180_000,
    )
    const replacementPid = replacementStart.pid as number
    assert.ok(Number.isInteger(replacementPid) && replacementPid !== a2Pid,
      'the replacement carries no new business PID')
    if (compatiblePair) {
      // The pairing is compatible by the actual candidate artifacts; the
      // replacement MUST authenticate and restore the same Session/held Turn.
      const replacement = await waitForReplacement(clientA2, a2Pid, 'Client A2 replacement')
      assert.equal(assertReexecRecordOrder(clientA2, a2Pid, boundary, 'Client A2 ordered reexec'), replacement.pid,
        'the ordered record ledger names another replacement PID')
      assert.equal(replacement.pid, replacementPid)
      assert.equal(replacement.hostAuthenticated.host?.instanceId, hostIdentity.instanceId,
        'the replacement authenticated another Host instance')
      assert.equal(replacement.restored.sessionId, sessionId, 'the replacement restored another Session')
      assert.equal(replacement.restored.sessionOpen, true, 'the replacement did not open the original Session')
      assert.equal(replacement.restored.sessionHistoryOpen, true, 'the replacement did not restore the Session history')
      assert.equal(replacement.restored.surfaceMounted, true, 'the replacement did not mount its surface')
      assert.equal(replacement.restored.transport, 'connected', 'the replacement transport is not connected')
      assert.equal(replacement.restored.clientBuildId, newProfile.buildId, 'the replacement did not run the new build')
      assert.equal(replacement.ready.openSessionId, sessionId, 'the replacement ready record carries another Session')
      await waitForPaintedText(clientA2, holdPrompt, 'the replacement painted the original prompt')

      assertPeerSurfaceKept(clientB, peerIndex, peerBoundary, hostIdentity, 'Client B across the replacement')
      await assertHostArtifactsKept(current, host, artifactsBefore, 'replacement handoff')
      assert.equal(c1WorkHadRelease(host.workRoot), false, 'the replacement handoff released the held Turn')
      assert.deepEqual(sessionLogFiles(current), sessionLogsBeforeReload, 'the replacement created a new Session log')
      assert.equal(turnEndCount(current, sessionId), 0, 'the replacement observed a turn/end before the barrier release')
      assert.equal(userPromptCount(current, sessionId, holdPrompt), 1, 'the admitted prompt was duplicated')

      await clientA2.close()
      await waitForPidGone(a2Pid, 'Client A2 old parent')
      await waitForPidGone(replacement.pid, 'Client A2 replacement')
    } else {
      // The pairing is INCOMPATIBLE by the actual candidate artifacts; the
      // replacement MUST refuse with the protocol reason, never authenticate
      // or mutate the old Host. A nonzero exit alone is not the contract.
      const parentExit = await clientA2.waitForRecord(
        record => record.m4r === 'handoff-parent-exit' && record.pid === a2Pid,
        'the old parent observed the refused replacement exit',
        180_000,
      )
      assert.equal(parentExit.signal, null, 'the refused replacement ended by a signal')
      assert.notEqual(parentExit.code, 0, 'the refused replacement exited zero')
      await waitForPaintedText(clientA2, 'different local protocol or DSH runtime',
        'the refused replacement printed the protocol-specific recovery line')
      assert.equal(
        clientA2.readRecords().some(record => record.m4a0 === 'host-authenticated' && record.pid === replacementPid),
        false,
        'the incompatible replacement authenticated NOTHING',
      )
      assert.equal(
        clientA2.readRecords().some(record => record.m4r === 'handoff-restored' && record.pid === replacementPid),
        false,
        'the incompatible replacement never published a restore',
      )
      const exit = await clientA2.waitForExit(120_000)
      assert.notEqual(exit.code, 0, 'the old Client exited zero after the refused handoff')
      assert.equal(exit.signal, null, 'the old Client ended by a signal after the refused handoff')
      await waitForPidGone(replacementPid, 'cross-protocol replacement')
      await clientA2.closeAfterHandoffFailure(exit.code!)
      await current.refreshClientBusinessPids(clientA2)
      assert.equal(await clientB.isAlive(), true, 'Client B died when the refused handoff closed A2')
      assertPeerSurfaceKept(clientB, peerIndex, peerBoundary, hostIdentity, 'Client B across the refused handoff')
      await assertHostArtifactsKept(current, host, artifactsBefore, 'cross-protocol handoff refusal')
      assert.equal(c1WorkHadRelease(host.workRoot), false, 'the refused handoff released the held Turn')
      assert.deepEqual(sessionLogFiles(current), sessionLogsBeforeReload, 'the refused handoff changed the Session logs')
      assert.equal(turnEndCount(current, sessionId), 0, 'the refused handoff settled the held Turn')
      assert.equal(userPromptCount(current, sessionId, holdPrompt), 1, 'the refused handoff duplicated the prompt')
    }

    const releaseBoundary = hostSessionEvents(current, sessionId)?.length ?? 0
    await current.releaseHeldTurn(host)
    await waitForC1Event(host.workRoot,
      event => event.kind === 'long-turn-released' && event.sessionId === sessionId,
      'the Host released the long Turn')
    await waitForHostSessionEventAfter(current, sessionId, releaseBoundary,
      event => event.type === 'turn/end', 'the Host settled the held Turn')
    await waitForPaintedText(clientB, 'long-turn answer 1', 'Client B read the original Turn settlement')

    const writeBoundary = hostSessionEvents(current, sessionId)?.length ?? 0
    await clientB.submit('peer-client-post-reload')
    await waitForHostSessionEventAfter(current, sessionId, writeBoundary,
      event => event.type === 'user/message' && JSON.stringify(event.data?.content ?? []).includes('peer-client-post-reload'),
      'Client B committed its own prompt')
    await waitForHostSessionEventAfter(current, sessionId, writeBoundary,
      event => event.type === 'turn/end', 'Client B settled its own Turn')
    assert.equal(userPromptCount(current, sessionId, 'peer-client-post-reload'), 1,
      'Client B committed its own prompt more than once')
    assert.equal(await clientB.isAlive(), true, 'Client B died after its own write')
    assert.equal((await clientB.businessPid()), bPid, 'Client B changed its business PID')

    await clientB.close()
    await waitForPidGone(bPid, 'Client B closed')
    await current.refreshClientBusinessPids(clientB)
    await current.stopHost(host)
    await current.finish()
  })
})

test('an old local/2 Client refuses a live local/3 Host without authenticating or mutating its Turn', async t => {
  await runScene(async scene => {
    const oldSide = await scene.installOldSideBySide()
    // The profile switch is the same official sequence: install the new build
    // while the old Host is live, stop the old Host, activate the profile, then
    // start the new-build Host that the old Client will refuse.
    const oldHost = await scene.startHost({ source: 'side-old', scenario: 'long-turn' })
    const newProfile = await scene.installNewProfileForReload()
    if (await installedLocalProtocol(oldSide.packageRoot) === await installedLocalProtocol(newProfile.packageRoot)) {
      t.skip('a compatible local/3 pair is covered by the main restore branch')
      return
    }
    await scene.stopHost(oldHost)
    const host = await scene.startHost({ source: 'profile', scenario: 'long-turn' })
    assert.equal(host.buildId, newProfile.buildId, 'the reverse-direction Host is not the new build')
    const artifactsBefore = await hostArtifacts(scene, host)
    const hostIdentity = artifactsBefore.identity

    const holder = await scene.startClient({ source: 'profile', label: 'reverse-new-holder' })
    const holderPid = (await holder.businessPid())!
    const holdPrompt = 'reverse-protocol-held-turn'
    await holder.submit(holdPrompt)
    await waitForPaintedText(holder, holdPrompt, 'the new-build holder painted its admitted prompt')
    const sessionId = (await waitForSurfaceSession(holder, 'the new-build holder opened the Session')).openSessionId
    const held = await waitForC1Event(host.workRoot,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      'the new-build Host held the reverse-direction Turn')
    assert.equal(held.agentStatus, 'running')
    const sessionLogsBefore = sessionLogFiles(scene)
    const holderBoundary = latestSurfaceStatus(holder)
    assert.ok(holderBoundary !== undefined, 'the new-build holder published a surface boundary')
    const holderIndex = recordIndex(holder)

    const oldClient = await scene.startClient({
      source: 'side-old',
      label: 'reverse-old-client',
      startupExpectation: 'expected-failure',
      expectedHostInstanceId: hostIdentity.instanceId,
    })
    const oldPid = (await oldClient.businessPid())!
    assert.notEqual(oldPid, holderPid)
    const exit = await oldClient.waitForExit(120_000)
    assert.notEqual(exit.code, 0, 'the old local/2 Client exited zero against the local/3 Host')
    assert.equal(exit.signal, null)
    assert.equal(
      oldClient.readRecords().some(record => record.m4a0 === 'host-authenticated' && record.pid === oldPid),
      false,
      'the old Client never authenticated the incompatible Host',
    )
    await waitForPaintedText(oldClient, 'local protocol', 'the old Client printed the protocol refusal')
    await oldClient.closeExpectedFailure(exit.code!)

    assert.equal(await holder.isAlive(), true, 'the live new-build holder died during the old Client refusal')
    assertPeerSurfaceKept(holder, holderIndex, holderBoundary, hostIdentity,
      'the new-build holder across the old Client refusal')
    await assertHostArtifactsKept(scene, host, artifactsBefore, 'old Client protocol refusal')
    assert.equal(c1WorkHadRelease(host.workRoot), false, 'the old Client refusal released the held Turn')
    assert.deepEqual(sessionLogFiles(scene), sessionLogsBefore, 'the old Client refusal changed the Session logs')
    assert.equal(turnEndCount(scene, sessionId), 0, 'the old Client refusal settled the held Turn')
    assert.equal(userPromptCount(scene, sessionId, holdPrompt), 1, 'the old Client refusal duplicated the prompt')

    const releaseBoundary = hostSessionEvents(scene, sessionId)?.length ?? 0
    await scene.releaseHeldTurn(host)
    await waitForC1Event(host.workRoot,
      event => event.kind === 'long-turn-released' && event.sessionId === sessionId,
      'the reverse-direction held Turn was released')
    await waitForHostSessionEventAfter(scene, sessionId, releaseBoundary,
      event => event.type === 'turn/end', 'the reverse-direction Host settled its Turn')
    await holder.close()
    await waitForPidGone(holderPid, 'the new-build holder closed')
    await scene.refreshClientBusinessPids(holder)
    await scene.stopHost(host)
    await scene.finish()
  })
})

test('the destructive target-invalid refusal keeps the live old Host, Session and held Turn', async () => {
  await runScene(async scene => {
    const oldSide = await scene.installOldSideBySide()
    const host = await scene.startHost({ source: 'side-old', scenario: 'long-turn' })
    const artifactsBefore = await hostArtifacts(scene, host)

    const holdPrompt = 'reload-missing-target-held-turn'
    const client = await scene.startClient({ source: 'side-old', label: 'target-invalid-client' })
    const clientPid = (await client.businessPid())!
    assert.ok(Number.isInteger(clientPid), 'the target-invalid Client has no real business PID')
    await client.submit(holdPrompt)
    await waitForPaintedText(client, holdPrompt, 'the target-invalid Client painted its admitted prompt')
    const sessionId = (await waitForSurfaceSession(client, 'the target-invalid Client opened the Session')).openSessionId
    await waitForC1Event(host.workRoot,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      'the target-invalid Turn was held')

    await scene.removeProfilePackageForReloadRefusal(host)
    await assertHostArtifactsKept(scene, host, artifactsBefore, 'official profile removal')
    const boundary = recordIndex(client)
    const baselineFrame = await client.text()
    await client.submit('/reload-client')
    await waitForReloadNotice(client, RELOAD_NOTICE.targetInvalid, 'target-invalid refusal', boundary, { baselineFrame })
    assertNoHandoffRequested(client, boundary, 'target-invalid refusal')
    assert.equal(await client.isAlive(), true, 'the target-invalid refusal killed the live Client')
    assert.equal((await client.businessPid()), clientPid, 'the target-invalid refusal changed the Client PID')
    await assertHostArtifactsKept(scene, host, artifactsBefore, 'target-invalid refusal')
    assert.equal(c1WorkHadRelease(host.workRoot), false, 'the target-invalid refusal released the held Turn')
    assert.notEqual(oldSide.buildId, '', 'the side-old build has no buildId')

    const releaseBoundary = hostSessionEvents(scene, sessionId)?.length ?? 0
    await scene.releaseHeldTurn(host)
    await waitForC1Event(host.workRoot,
      event => event.kind === 'long-turn-released' && event.sessionId === sessionId,
      'the target-invalid Turn completed')
    await waitForHostSessionEventAfter(scene, sessionId, releaseBoundary,
      event => event.type === 'turn/end', 'the target-invalid Host settled the Turn')
    await client.close()
    await waitForPidGone(clientPid, 'the target-invalid Client closed')
    await scene.refreshClientBusinessPids(client)
    await scene.stopHost(host)
    await scene.finish()
  })
})
