import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { test } from 'vitest'
import { parse as parseYaml, stringify as yamlStringify } from 'yaml'

import { createUpgradeScene, type UpgradeScene } from '../../support/split-upgrade-fixture.ts'
import {
  assertHostArtifactsKept,
  assertPeerSurfaceKept,
  assertReexecRecordOrder,
  hostArtifacts,
  hostSessionEvents,
  latestSurfaceStatus,
  recordIndex,
  turnEndCount,
  userPromptCount,
  waitForAcceptedHandoff,
  waitForC1Event,
  waitForClearedComposer,
  waitForClientClosed,
  waitForHostSessionEventAfter,
  waitForPaintedText,
  waitForReplacement,
  waitForSurfaceSession,
} from './reload-observation.ts'

const REPO_ROOT = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))))
const CONTROL_FIXTURE_SOURCE = join(REPO_ROOT, 'scripts', 'fixtures', 'active-profile-hmr-control.mjs')
const ZERO_OWNERS = { typert: 0, connection: 0, remote: 0, fileUpload: 0, sessions: 0, jobs: 0 }

async function waitForCondition<T>(
  check: () => T | undefined | false,
  label: string,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = check()
    if (value !== undefined && value !== false) return value
    if (Date.now() >= deadline) {
      throw new Error(`active-profile-host-upgrade: timed out waiting for ${label}`)
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

function readJsonl(filePath: string): Array<Record<string, any>> {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as Record<string, any>)
}

async function runHostCmd(workRoot: string, op: string, params: Record<string, unknown> = {}): Promise<any> {
  const id = `${op}-${randomUUID().slice(0, 8)}`
  const resultPath = join(workRoot, `hmr-cmd-result-${id}.json`)
  const errorPath = join(workRoot, 'hmr-cmd-result-error.json')
  rmSync(resultPath, { force: true })
  rmSync(errorPath, { force: true })
  writeFileSync(join(workRoot, 'hmr-cmd.json'), JSON.stringify({ id, op, ...params }), { mode: 0o600 })
  const payload = await waitForCondition(() => {
    if (existsSync(errorPath)) {
      const err = JSON.parse(readFileSync(errorPath, 'utf8'))
      rmSync(errorPath, { force: true })
      throw new Error(`Host command ${op} failed: ${String(err.error)}`)
    }
    if (!existsSync(resultPath)) return undefined
    const parsed = JSON.parse(readFileSync(resultPath, 'utf8'))
    rmSync(resultPath, { force: true })
    return parsed
  }, `Host command ${op}`, 60_000)
  assert.equal(payload.ok, true, `Host command ${op} did not succeed`)
  return payload.result
}

function upsertControlPluginInUserPatch(profileDir: string, controlPath: string, marker: string): void {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const raw = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  const parsed = raw.trim() === '' ? [] : parseYaml(raw)
  const doc: Array<Record<string, any>> = Array.isArray(parsed) ? parsed : []
  const controlUrl = pathToFileURL(controlPath).href
  let updated = false
  for (const entry of doc) {
    if (Array.isArray(entry?.insert)) {
      for (const row of entry.insert) {
        if (row?.id === 'active-profile-hmr-control') {
          row.name = controlUrl
          row.config = { marker }
          updated = true
        }
      }
    }
  }
  if (!updated) {
    doc.push({
      insert: [{
        id: 'active-profile-hmr-control',
        name: controlUrl,
        config: { marker },
      }],
    })
  }
  writeFileSync(patchPath, yamlStringify(doc), { mode: 0o600 })
}

async function runScene(run: (scene: UpgradeScene) => Promise<void>): Promise<void> {
  let scene: UpgradeScene | undefined
  let primary: unknown
  try {
    scene = await createUpgradeScene()
    await run(scene)
  } catch (error) {
    primary = error
  } finally {
    if (scene !== undefined) {
      try {
        await scene.dispose()
      } catch (cleanupError) {
        if (primary !== undefined) {
          throw new AggregateError([primary, cleanupError], 'active-profile-host-upgrade failed and its Scene cleanup also failed')
        }
        throw cleanupError
      }
    }
  }
  if (primary !== undefined) throw primary
}

test('root-owned Host runtime survives active profile live install while independent HMR, live Settings, Client reload, in-flight work, and explicit Host adoption all succeed', async () => {
  await runScene(async current => {
    const profileDir = current.installation.profileDir
    const controlPath = join(profileDir, 'active-profile-hmr-control.mjs')
    const controlSourceV1 = readFileSync(CONTROL_FIXTURE_SOURCE, 'utf8')
    writeFileSync(controlPath, controlSourceV1, { mode: 0o600 })
    upsertControlPluginInUserPatch(profileDir, controlPath, 'initial')

    const host = await current.startHost({ source: 'profile', scenario: 'active-profile-upgrade' })
    const artifactsBefore = await hostArtifacts(current, host)
    const hostIdentity = artifactsBefore.identity
    const controlLogPath = join(host.workRoot, 'hmr-control.jsonl')

    await waitForCondition(
      () => readJsonl(controlLogPath).find(e => e.kind === 'control-start' && e.version === 'v1' && e.marker === 'initial'),
      'independent control plugin v1 start',
    )

    // Attach Client A and Client B to one Session and run a warm Turn.
    const clientA = await current.startClient({ source: 'profile', label: 'upg-a' })
    const aPid = (await clientA.businessPid())!
    assert.ok(Number.isInteger(aPid), 'Client A has no real business PID')
    await clientA.submit('upg:warm')
    await waitForPaintedText(clientA, 'upg-warm-answer', 'Client A completed warm Turn')
    const sessionId = (await waitForSurfaceSession(clientA, 'Client A opened the Session')).openSessionId

    const clientB = await current.startClient({ source: 'profile', label: 'upg-b', sessionId })
    await waitForPaintedText(clientB, 'upg-warm-answer', 'Client B attached to the Session')
    const peerBoundary = latestSurfaceStatus(clientB)
    assert.ok(peerBoundary !== undefined, 'Client B published no surface-status boundary')
    const peerIndex = recordIndex(clientB)

    // Snapshot baseline root owner, private service identities, and held Session/Agent.
    const baselineFacts = await runHostCmd(host.workRoot, 'snapshot', { sessionId })
    assert.equal(baselineFacts.ownerFiberState, 2, 'root owner fiber is not ACTIVE')
    assert.equal(baselineFacts.ownerFiberCount, 1, 'root owner is not singleton')
    assert.equal(baselineFacts.ownerStatusTransitions, 0, 'root owner had unexpected status transitions before upgrade')
    assert.ok(baselineFacts.agentId !== null && baselineFacts.sessionObjId !== null, 'held Agent/Session missing')

    // Start one real piTuiTerminalProgress.watch iterator before holding the Turn.
    await runHostCmd(host.workRoot, 'start-watch', { sessionId })
    await waitForCondition(
      () => readJsonl(join(host.workRoot, 'events.jsonl')).find(e => e.kind === 'watch-frame' && e.sessionId === sessionId),
      'initial terminal progress watch snapshot',
    )

    // Submit held Turn from Client A and wait for real long-turn-held + running frame.
    const turnCountBefore = turnEndCount(current, sessionId)
    await clientA.submit('upg:long-turn')
    await waitForC1Event(
      host.workRoot,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      'held Turn reached long-turn-held',
    )
    const runningFrame = await waitForCondition(
      () => readJsonl(join(host.workRoot, 'events.jsonl')).find(
        e => e.kind === 'watch-frame' && e.sessionId === sessionId && e.running === true,
      ),
      'terminal progress watch running=true frame',
    )

    // Start an independent background Job on a separate Session held across the upgrade.
    const clientJob = await current.startClient({ source: 'profile', label: 'upg-job' })
    await clientJob.submit('upg:job')
    await waitForPaintedText(clientJob, 'upg-job-accepted', 'background Job accepted before upgrade')

    // Live in-place official install of pair.new while the Profile Host is active!
    const liveInstall = await current.installNewProfileWhileHostActive(host)
    assert.equal(liveInstall.version, current.pair.new.version, 'live install version mismatch')
    assert.equal(liveInstall.ownerBytesChanged, true, 'installed host-runtime-owner.mjs bytes did not change')
    assert.equal(liveInstall.preferencesBytesChanged, true, 'installed preferences.mjs bytes did not change')
    assert.equal(turnEndCount(current, sessionId), turnCountBefore, 'held Turn settled prematurely during live install')

    // Natural watcher window: update independent control plugin bytes (v1 -> v2) and user patch marker.
    writeFileSync(controlPath, controlSourceV1.replace("version = 'v1'", "version = 'v2'"), { mode: 0o600 })
    upsertControlPluginInUserPatch(profileDir, controlPath, 'after-upgrade')
    await waitForCondition(
      () => readJsonl(controlLogPath).find(e => e.kind === 'control-dispose' && e.version === 'v1'),
      'natural watcher disposed independent control plugin v1',
    )
    await waitForCondition(
      () => readJsonl(controlLogPath).find(e => e.kind === 'control-start' && e.version === 'v2' && e.marker === 'after-upgrade'),
      'natural watcher started independent control plugin v2 with after-upgrade marker',
    )

    // Explicit official reconciliation: prove changed root-owned module is classified unmanaged-plugin.
    const reconciled = await runHostCmd(host.workRoot, 'reconcile', { sessionId })
    assert.equal(reconciled.restartReason, null, `unexpected restartReason: ${String(reconciled.restartReason)}`)
    const sameMapping = liveInstall.oldRealpath === liveInstall.newRealpath
    if (sameMapping) {
      const ownerPending = (reconciled.pending as Array<{ url?: string; reason?: string }>).find(
        item => typeof item.url === 'string' && item.url.includes('host-runtime-owner.mjs') && item.reason === 'unmanaged-plugin',
      )
      assert.ok(ownerPending !== undefined, `expected unmanaged-plugin pending entry for host-runtime-owner.mjs, got ${JSON.stringify(reconciled.pending)}`)
    }
    const afterFacts = reconciled.facts
    assert.equal(afterFacts.ownerFiberState, 2, 'root owner fiber is no longer ACTIVE')
    assert.equal(afterFacts.ownerFiberUid, baselineFacts.ownerFiberUid, 'root owner fiberUid changed')
    assert.equal(afterFacts.ownerFiberId, baselineFacts.ownerFiberId, 'root owner fiber object changed')
    assert.equal(afterFacts.ownerCallbackId, baselineFacts.ownerCallbackId, 'root owner callback changed')
    assert.equal(afterFacts.ownerStatusTransitions, 0, 'root owner left ACTIVE during active profile upgrade')
    assert.deepEqual(afterFacts.services, baselineFacts.services, 'private Host service object identities changed')
    assert.equal(afterFacts.agentId, baselineFacts.agentId, 'held Agent object identity changed')
    assert.equal(afterFacts.sessionObjId, baselineFacts.sessionObjId, 'held Session object identity changed')
    assert.notEqual(
      afterFacts.preferencesProviderId,
      baselineFacts.preferencesProviderId,
      'canonical piTuiPreferences provider did not rotate to a new generation',
    )

    // Official Settings roundtrip A -> B -> A through ConfigEditor, live provider, disk, and real Agent prompt assembly.
    const settingsRoundtrip = await runHostCmd(host.workRoot, 'settings-roundtrip', { sessionId })
    assert.equal(settingsRoundtrip.stepB.readback, 'explanatory')
    assert.equal(settingsRoundtrip.stepB.live, 'explanatory')
    assert.match(String(settingsRoundtrip.stepB.assembledStyle ?? ''), /explanatory/iu)
    assert.equal(settingsRoundtrip.stepA.readback, 'concise')
    assert.equal(settingsRoundtrip.stepA.live, 'concise')
    assert.match(String(settingsRoundtrip.stepA.assembledStyle ?? ''), /concise/iu)
    const patchOnDisk = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    assert.match(patchOnDisk, /responseStyle:\s*concise/u, 'persisted user patch did not record restored concise style')

    // Real user /reload-client on Client A while held Turn and Client B remain live.
    const reloadBoundary = recordIndex(clientA)
    await clientA.submit('/reload-client')
    const requested = await waitForAcceptedHandoff(clientA, aPid, 'Client A live-upgrade reload', reloadBoundary)
    assert.equal(requested.targetBuildId, liveInstall.buildId)
    assert.equal(requested.targetBundleVersion, liveInstall.version)
    assert.equal(requested.sessionId, sessionId)
    assert.equal(requested.expectedHostInstanceId, hostIdentity.instanceId)

    const closed = await waitForClientClosed(clientA, aPid, 'Client A closed old build')
    assert.deepEqual(closed.owners, ZERO_OWNERS)
    const replacement = await waitForReplacement(clientA, aPid, 'Client A replacement on new build')
    assert.equal(assertReexecRecordOrder(clientA, aPid, reloadBoundary, 'Client A ordered reexec'), replacement.pid)
    assert.notEqual(replacement.pid, aPid)
    assert.equal(replacement.hostAuthenticated.host?.instanceId, hostIdentity.instanceId)
    assert.equal(replacement.restored.sessionId, sessionId)
    assert.equal(replacement.restored.sessionOpen, true)
    assertPeerSurfaceKept(clientB, peerIndex, peerBoundary, hostIdentity, 'Client B kept across live upgrade and reload')
    await assertHostArtifactsKept(current, host, artifactsBefore, 'Host kept across live upgrade and reload')

    // Release held Turn and held Job; verify exact single settlement and watch continuity.
    await current.releaseHeldTurn(host)
    writeFileSync(join(host.workRoot, 'job.release'), 'release\n', { mode: 0o600 })
    await waitForCondition(
      () => turnEndCount(current, sessionId) === turnCountBefore + 1,
      'held Turn settled exactly once after release',
    )
    const doneFrame = await waitForCondition(
      () => readJsonl(join(host.workRoot, 'events.jsonl')).find(
        e => e.kind === 'watch-frame'
          && e.sessionId === sessionId
          && e.running === false
          && e.outcome === 'done'
          && e.hostEpoch === runningFrame.hostEpoch
          && e.agentEpoch === runningFrame.agentEpoch
          && typeof e.revision === 'number'
          && e.revision > runningFrame.revision,
      ),
      'same terminal progress watch iterator received done frame',
    )
    assert.equal(doneFrame.hostEpoch, runningFrame.hostEpoch)
    await runHostCmd(host.workRoot, 'stop-watch', { sessionId })

    // New Client A submits a post-reload Turn (no replay of earlier prompts).
    const eventsBeforePostReload = (hostSessionEvents(current, sessionId) ?? []).length
    const longTurnPromptCountBefore = userPromptCount(current, sessionId, 'upg:long-turn')
    await clientA.submit('upg:post-reload')
    await waitForHostSessionEventAfter(
      current,
      sessionId,
      eventsBeforePostReload,
      event => event.type === 'turn/end',
      'post-reload Turn settled on new Client A',
    )
    await waitForPaintedText(clientA, 'upg-post-reload-answer', 'new Client A painted post-reload answer')
    assert.equal(userPromptCount(current, sessionId, 'upg:long-turn'), longTurnPromptCountBefore, 'held prompt replayed')

    // Correlated private Remote read: new Client A triggers @ completion -> observed on real Host service sink.
    const uniqueFileName = `active-profile-upgrade-${randomUUID().slice(0, 8)}.txt`
    const workspaceFile = join(current.installation.base.cwd, uniqueFileName)
    writeFileSync(workspaceFile, 'active-profile-upgrade-probe\n', { mode: 0o600 })
    try {
      await clientA.type(`@${uniqueFileName.slice(0, 26)}`)
      const observedRead = await waitForCondition(
        () => readJsonl(join(host.workRoot, 'events.jsonl')).find(
          e => e.kind === 'private-file-ref-list'
            && e.sessionId === sessionId
            && typeof e.peerId === 'string'
            && e.peerId !== ''
            && Array.isArray(e.paths)
            && e.paths.some((p: string) => p.includes(uniqueFileName)),
        ),
        'correlated private piTuiFileReferences.list invocation from new Client A',
      )
      assert.equal(observedRead.principalKind, 'owner', 'private Remote read was not authenticated as Owner peer')
      await waitForPaintedText(clientA, uniqueFileName, 'new Client A painted private Remote file candidate')
      await clientA.press('Escape')
      await clientA.terminal.write('\x7f'.repeat(120))
      await waitForClearedComposer(clientA, '@active-profile-upgrade-', 'new Client A cleared @ query')
    } finally {
      rmSync(workspaceFile, { force: true })
    }

    // Close Clients, explicitly stop OLD Host, then start NEW Host (no reinstall) and verify adoption.
    await clientJob.close()
    await clientB.close()
    await clientA.close()
    const oldExit = await current.stopHost(host)
    assert.equal(oldExit.code, 0, `OLD Host did not exit 0: ${JSON.stringify(oldExit)}`)

    const newHost = await current.startHost({ source: 'profile', scenario: 'active-profile-upgrade' })
    assert.equal(newHost.buildId, liveInstall.buildId, 'NEW Host did not adopt the already-installed new build')
    const newStatus = await current.hostStatus(newHost)
    assert.notEqual(newStatus.localHost.instanceId, hostIdentity.instanceId, 'NEW Host reused OLD instanceId')
    assert.equal(newStatus.rootRuntimeOwner?.state, 'active', 'NEW Host rootRuntimeOwner is not active')

    const adoptClient = await current.startClient({ source: 'profile', label: 'upg-adopt', sessionId })
    await waitForPaintedText(adoptClient, 'upg-post-reload-answer', 'NEW Host served durable Session readback')
    await adoptClient.close()
    await current.stopHost(newHost)
    await current.finish()
  })
})
