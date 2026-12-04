import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { test } from 'vitest'
import { parse as parseYaml, stringify as yamlStringify } from 'yaml'

import { createUpgradeScene, requireSameInstalledProtocol, type UpgradeScene } from '../../support/split-upgrade-fixture.ts'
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
const REQUIRED_PRIVATE_SERVICES = [
  'piTuiFileReferences',
  'piTuiTerminalProgress',
  'piTuiWebAccess',
  'piTuiAcpAccess',
  'piTuiHostUserShell',
  'piTuiSkills',
  'piTuiAuthorization',
  'piTuiCredentialRecords',
  'piTuiSessionPolicy',
  'piTuiDefaultModel',
  'piTuiPromptPresence',
  'piTuiHistorySearch',
] as const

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

function readCanonicalResponseStyleFromPatchYaml(raw: string | null): string | null {
  if (raw === null || raw.trim() === '') return null
  const parsed = parseYaml(raw)
  if (!Array.isArray(parsed)) return null
  for (const entry of parsed) {
    if (entry?.id === 'pi-tui-preferences' && typeof entry?.config?.responseStyle === 'string') {
      return entry.config.responseStyle
    }
    if (Array.isArray(entry?.insert)) {
      for (const row of entry.insert) {
        if (row?.id === 'pi-tui-preferences' && typeof row?.config?.responseStyle === 'string') {
          return row.config.responseStyle
        }
      }
    }
  }
  return null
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

function assertAllPrivateServicesIntact(actual: Record<string, any>, baseline: Record<string, any>, label: string): void {
  for (const key of REQUIRED_PRIVATE_SERVICES) {
    assert.ok(typeof baseline.services[key] === 'string', `${label}: baseline service ${key} missing`)
    assert.equal(actual.services[key], baseline.services[key], `${label}: service ${key} identity changed`)
  }
  assert.equal(actual.ownerFiberState, 2, `${label}: root owner fiber is not ACTIVE`)
  assert.equal(actual.ownerFiberCount, 1, `${label}: root owner fiber is not singleton`)
  assert.equal(actual.ownerFiberUid, baseline.ownerFiberUid, `${label}: root owner fiberUid changed`)
  assert.equal(actual.ownerFiberId, baseline.ownerFiberId, `${label}: root owner fiber object changed`)
  assert.equal(actual.ownerCallbackId, baseline.ownerCallbackId, `${label}: root owner callback changed`)
  assert.equal(actual.childFiberCount, baseline.childFiberCount, `${label}: root owner child fiber count changed`)
  assert.deepEqual(actual.childFiberUids, baseline.childFiberUids, `${label}: root owner child fiber UIDs changed`)
  assert.equal(actual.ownerStatusTransitions, 0, `${label}: root owner left ACTIVE`)
  assert.equal(actual.childStatusTransitions, 0, `${label}: root owner child fiber left ACTIVE`)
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
    const eventsPath = join(host.workRoot, 'events.jsonl')

    // Positive observer control: verify v1 starts and explicit v1 -> v2 replace is observed before live install.
    await waitForCondition(
      () => readJsonl(controlLogPath).find(e => e.kind === 'control-start' && e.version === 'v1' && e.marker === 'initial'),
      'independent control plugin v1 start',
    )
    // Register the Host internal/status observer BEFORE the v1 -> v2 control transition
    // so the same observer proves it actually fires on real fiber disposal/re-activation.
    const preControlFacts = await runHostCmd(host.workRoot, 'snapshot', {})
    assert.equal(preControlFacts.ownerStatusTransitions, 0)
    assert.equal(preControlFacts.childStatusTransitions, 0)
    assert.equal(preControlFacts.controlStatusTransitions, 0)

    writeFileSync(controlPath, controlSourceV1.replace("version = 'v1'", "version = 'v2'"), { mode: 0o600 })
    upsertControlPluginInUserPatch(profileDir, controlPath, 'pre-upgrade')
    await waitForCondition(
      () => readJsonl(controlLogPath).find(e => e.kind === 'control-dispose' && e.version === 'v1'),
      'positive observer control disposed v1',
    )
    await waitForCondition(
      () => readJsonl(controlLogPath).find(e => e.kind === 'control-start' && e.version === 'v2' && e.marker === 'pre-upgrade'),
      'positive observer control started v2',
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

    // Snapshot baseline root owner (resolved via exact loader.import + registry key) & all 12 private services.
    const baselineFacts = await runHostCmd(host.workRoot, 'snapshot', { sessionId })
    assert.equal(baselineFacts.ownerFiberState, 2, 'root owner fiber is not ACTIVE')
    assert.equal(baselineFacts.ownerFiberCount, 1, 'root owner is not singleton')
    assert.ok(baselineFacts.childFiberCount >= 12, `expected >= 12 root owner child fibers, got ${String(baselineFacts.childFiberCount)}`)
    assert.equal(baselineFacts.ownerStatusTransitions, 0)
    assert.equal(baselineFacts.childStatusTransitions, 0)
    assert.ok(
      baselineFacts.controlStatusTransitions > 0,
      `internal/status observer did not record control plugin transition during v1->v2 (got ${String(baselineFacts.controlStatusTransitions)})`,
    )
    for (const key of REQUIRED_PRIVATE_SERVICES) {
      assert.ok(typeof baselineFacts.services[key] === 'string', `baseline missing required private service ${key}`)
    }
    assert.ok(baselineFacts.agentId !== null && baselineFacts.sessionObjId !== null, 'held Agent/Session missing')

    // Positive controls for transparent private Remote observer: warm @ reads from old Client A and Client B.
    // Also create the post-reload probe file before the first workspace index scan so it is present in the Host file index cache.
    const warmFileA = `upg-warm-a-${randomUUID().slice(0, 8)}.txt`
    const warmFileB = `upg-warm-b-${randomUUID().slice(0, 8)}.txt`
    const uniqueFileName = `active-profile-upgrade-${randomUUID().slice(0, 8)}.txt`
    const uniquePrefix = uniqueFileName.slice(0, 26)
    const warmPathA = join(current.installation.base.cwd, warmFileA)
    const warmPathB = join(current.installation.base.cwd, warmFileB)
    const workspaceFile = join(current.installation.base.cwd, uniqueFileName)
    writeFileSync(warmPathA, 'warm-a\n', { mode: 0o600 })
    writeFileSync(warmPathB, 'warm-b\n', { mode: 0o600 })
    writeFileSync(workspaceFile, 'active-profile-upgrade-probe\n', { mode: 0o600 })
    let warmPeerA: string
    let warmPeerB: string
    try {
      const warmBoundaryA = Date.now()
      await clientA.type(`@${warmFileA.slice(0, 18)}`)
      const warmReadA = await waitForCondition(
        () => readJsonl(eventsPath).find(
          e => e.kind === 'private-file-ref-list'
            && e.time >= warmBoundaryA
            && e.sessionId === sessionId
            && e.principalKind === 'owner'
            && typeof e.peerId === 'string' && e.peerId !== ''
            && e.resultKind === 'ok'
            && Array.isArray(e.paths) && e.paths.some((p: string) => p.includes(warmFileA)),
        ),
        'warm-A positive control private piTuiFileReferences.list',
      )
      warmPeerA = warmReadA.peerId
      await clientA.press('Escape')
      await clientA.terminal.write('\x7f'.repeat(80))
      await waitForClearedComposer(clientA, '@upg-warm-a-', 'Client A cleared warm-A query')

      const warmBoundaryB = Date.now()
      await clientB.type(`@${warmFileB.slice(0, 18)}`)
      const warmReadB = await waitForCondition(
        () => readJsonl(eventsPath).find(
          e => e.kind === 'private-file-ref-list'
            && e.time >= warmBoundaryB
            && e.sessionId === sessionId
            && e.principalKind === 'owner'
            && typeof e.peerId === 'string' && e.peerId !== ''
            && e.resultKind === 'ok'
            && Array.isArray(e.paths) && e.paths.some((p: string) => p.includes(warmFileB)),
        ),
        'warm-B positive control private piTuiFileReferences.list',
      )
      warmPeerB = warmReadB.peerId
      assert.notEqual(warmPeerA, warmPeerB, 'Client A and Client B must hold distinct Owner peer IDs')
      await clientB.press('Escape')
      await clientB.terminal.write('\x7f'.repeat(80))
      await waitForClearedComposer(clientB, '@upg-warm-b-', 'Client B cleared warm-B query')
    } finally {
      rmSync(warmPathA, { force: true })
      rmSync(warmPathB, { force: true })
    }

    // Start one real piTuiTerminalProgress.watch iterator before holding the Turn.
    await runHostCmd(host.workRoot, 'start-watch', { sessionId })
    await waitForCondition(
      () => readJsonl(eventsPath).find(e => e.kind === 'watch-frame' && e.frameKind === 'snapshot' && e.sessionId === sessionId),
      'initial terminal progress watch snapshot',
    )

    // 1) Held Turn on Client A/B Session.
    const turnEndsBefore = turnEndCount(current, sessionId)
    await clientA.submit('upg:long-turn')
    const heldTurnEvent = await waitForC1Event(
      host.workRoot,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      'held Turn reached long-turn-held',
    )
    const heldTurnStart = await waitForCondition(
      () => [...(hostSessionEvents(current, sessionId) ?? [])].reverse().find(e => e.type === 'turn/start'),
      'durable turn/start for held Turn',
    )
    assert.equal(userPromptCount(current, sessionId, 'upg:long-turn'), 1, 'held Turn prompt count before upgrade must be 1')
    const runningFrame = await waitForCondition(
      () => readJsonl(eventsPath).find(
        e => e.kind === 'watch-frame' && e.sessionId === sessionId && e.running === true,
      ),
      'terminal progress watch running=true frame',
    )

    // §6.4 Settings pre-install baseline A='concise' on the live held Agent via official ConfigEditor, live provider, disk YAML, and Agent-scoped prompt assembly.
    const settingsBeforeA = await runHostCmd(host.workRoot, 'settings-set', { sessionId, style: 'concise' })
    assert.equal(settingsBeforeA.readback, 'concise')
    assert.equal(settingsBeforeA.live, 'concise')
    assert.equal(
      readCanonicalResponseStyleFromPatchYaml(settingsBeforeA.diskPatchRaw),
      'concise',
      'canonical pi-tui-preferences row on disk did not persist concise before upgrade',
    )
    assert.match(String(settingsBeforeA.assembledStyle ?? ''), /concise/iu, 'pre-install Agent prompt assembly must be concise')

    // 2) Held background Job on an independent Session — require genuine official jobId admission.
    const clientJob = await current.startClient({ source: 'profile', label: 'upg-job' })
    await clientJob.submit('upg:job')
    const startedJob = await waitForCondition(
      () => readJsonl(eventsPath).find(
        e => e.kind === 'job-event' && e.event === 'registered' && typeof e.jobId === 'string' && e.jobId !== '',
      ),
      'official background Job registered event',
    )
    const originalJobId = startedJob.jobId as string
    await waitForPaintedText(clientJob, 'upg-job-accepted', 'background Job accepted before upgrade')

    // 3) Held Subagent Child on an independent Session — require real subagent-start + child-stream-held.
    const clientChild = await current.startClient({ source: 'profile', label: 'upg-child' })
    await clientChild.submit('upg:child')
    const childParentSessionId = (await waitForSurfaceSession(clientChild, 'clientChild opened Session')).openSessionId
    const startedSubagent = await waitForCondition(
      () => readJsonl(eventsPath).find(e => e.kind === 'subagent-start' && typeof e.childId === 'string' && typeof e.runId === 'string'),
      'official subagent-start event before upgrade',
    )
    const originalChildId = startedSubagent.childId as string
    const originalChildRunId = startedSubagent.runId as string
    const heldChild = await waitForCondition(
      () => readJsonl(eventsPath).find(e => e.kind === 'child-stream-held' && e.sessionId === originalChildId),
      'real subagent child held before upgrade',
    )
    const originalChildSessionId = heldChild.sessionId as string

    // 4) Pending Question on an independent Session — require official question-request + durable tool/call + painted modal.
    const clientQuestion = await current.startClient({ source: 'profile', label: 'upg-question' })
    await clientQuestion.submit('upg:question')
    const pendingQuestion = await waitForCondition(
      () => readJsonl(eventsPath).find(e => e.kind === 'question-request' && typeof e.sessionId === 'string'),
      'official pending Question request before upgrade',
    )
    const questionSessionId = pendingQuestion.sessionId as string
    const questionToolCall = await waitForCondition(
      () => (hostSessionEvents(current, questionSessionId) ?? []).find(
        e => e.type === 'tool/call' && e.data?.name === 'ask_user_question',
      ),
      'durable ask_user_question tool/call before upgrade',
    )
    const originalQuestionCallId = String(questionToolCall.data?.callId)
    assert.ok(originalQuestionCallId.length > 0, 'durable Question callId missing')
    await waitForPaintedText(clientQuestion, '[1] Proceed', 'pending Question modal painted before upgrade')

    // 5) Pending Approval on an independent Session — require official approval-request + durable approval/asked + painted sheet.
    // Track waterfall callId separately from durable approval/asked request id.
    const clientApproval = await current.startClient({ source: 'profile', label: 'upg-approval' })
    await clientApproval.submit('upg:approval')
    const pendingApproval = await waitForCondition(
      () => readJsonl(eventsPath).find(e => e.kind === 'approval-request' && typeof e.sessionId === 'string'),
      'official pending Approval request before upgrade',
    )
    const approvalSessionId = pendingApproval.sessionId as string
    const originalApprovalWaterfallCallId = typeof pendingApproval.callId === 'string' && pendingApproval.callId !== ''
      ? pendingApproval.callId
      : null
    const approvalAsked = await waitForCondition(
      () => (hostSessionEvents(current, approvalSessionId) ?? []).find(e => e.type === 'approval/asked'),
      'durable approval/asked event before upgrade',
    )
    const originalApprovalRequestId = String(approvalAsked.data?.id ?? '')
    assert.ok(originalApprovalRequestId.length > 0, 'durable Approval request id missing')
    await waitForPaintedText(clientApproval, '[y] Allow once', 'pending Approval sheet painted before upgrade')

    // 6) In-flight private HostUserShell.run workload (`!`) on the idle clientJob Session.
    const jobSessionId = (await waitForSurfaceSession(clientJob, 'clientJob opened Session')).openSessionId
    const shellStartedPath = join(current.installation.base.cwd, '.upg-shell.started')
    const shellReleasePath = join(current.installation.base.cwd, '.upg-shell.release')
    const shellDonePath = join(current.installation.base.cwd, '.upg-shell.done')
    rmSync(shellStartedPath, { force: true })
    rmSync(shellReleasePath, { force: true })
    rmSync(shellDonePath, { force: true })
    const jobEventsBeforeShell = (hostSessionEvents(current, jobSessionId) ?? []).length
    await clientJob.type('!')
    await clientJob.type("printf 'started' > .upg-shell.started; while [ ! -f .upg-shell.release ]; do sleep 0.05; done; printf 'done' > .upg-shell.done; printf 'upg-shell-done\\n'")
    await clientJob.press('Enter')
    await waitForCondition(
      () => existsSync(shellStartedPath),
      'in-flight private HostUserShell.run subprocess started before upgrade',
    )

    // Live in-place official install of pair.new while the Profile Host is active.
    const liveInstall = await current.installNewProfileWhileHostActive(host)
    assert.equal(liveInstall.version, current.pair.new.version, 'live install version mismatch')
    assert.equal(liveInstall.ownerBytesChanged, true, 'installed host-runtime-owner.mjs bytes did not change')
    assert.equal(liveInstall.preferencesBytesChanged, true, 'installed preferences.mjs bytes did not change')
    const mappingMode = liveInstall.oldRealpath === liveInstall.newRealpath ? 'same-url' : 'changed-mapping'
    assert.equal(mappingMode, 'same-url', `expected same-url live install mapping, got ${liveInstall.oldRealpath} -> ${liveInstall.newRealpath}`)
    await requireSameInstalledProtocol(
      'the active-profile live reload scenario',
      current.initialOldProfile.packageRoot,
      liveInstall.packageRoot,
    )
    assert.equal(turnEndCount(current, sessionId), turnEndsBefore, 'held Turn settled prematurely during live install')

    // Natural watcher window: update independent control plugin bytes (v2 -> v3) and user patch marker.
    writeFileSync(controlPath, controlSourceV1.replace("version = 'v1'", "version = 'v3'"), { mode: 0o600 })
    upsertControlPluginInUserPatch(profileDir, controlPath, 'after-upgrade')
    await waitForCondition(
      () => readJsonl(controlLogPath).find(e => e.kind === 'control-dispose' && e.version === 'v2'),
      'natural watcher disposed independent control plugin v2',
    )
    await waitForCondition(
      () => readJsonl(controlLogPath).find(e => e.kind === 'control-start' && e.version === 'v3' && e.marker === 'after-upgrade'),
      'natural watcher started independent control plugin v3 with after-upgrade marker',
    )

    // Natural-window snapshot BEFORE explicit reconcile (lock-only barrier, no reconcileProfile()).
    const naturalFacts = await runHostCmd(host.workRoot, 'natural-snapshot', { sessionId })
    assertAllPrivateServicesIntact(naturalFacts, baselineFacts, 'natural HMR window before reconcile')
    assert.equal(naturalFacts.agentId, baselineFacts.agentId, 'held Agent changed during natural HMR')
    assert.equal(naturalFacts.sessionObjId, baselineFacts.sessionObjId, 'held Session changed during natural HMR')
    assert.notEqual(
      naturalFacts.preferencesProviderId,
      baselineFacts.preferencesProviderId,
      'canonical piTuiPreferences provider did not rotate naturally before explicit reconcile',
    )
    // Confirm all in-flight work is still pending after natural HMR.
    const eventsAfterNatural = readJsonl(eventsPath)
    assert.equal(eventsAfterNatural.some(e => e.kind === 'job-event' && e.jobId === originalJobId && e.event === 'settled'), false, 'Job settled prematurely')
    assert.equal(eventsAfterNatural.some(e => e.kind === 'child-stream-released' && e.sessionId === originalChildSessionId), false, 'Child released prematurely')
    assert.equal(eventsAfterNatural.some(e => e.kind === 'subagent-end' && e.childId === originalChildId), false, 'Subagent Child ended prematurely')
    assert.equal(eventsAfterNatural.some(e => e.kind === 'question-settled' && e.sessionId === questionSessionId), false, 'Question settled prematurely')
    assert.equal(
      eventsAfterNatural.some(e => e.kind === 'approval-settled' && (originalApprovalWaterfallCallId === null || e.callId === originalApprovalWaterfallCallId)),
      false,
      'Approval settled prematurely',
    )
    assert.equal(eventsAfterNatural.some(e => e.kind === 'watch-ended' && e.sessionId === sessionId), false, 'Watch ended prematurely')

    // Explicit official reconciliation: prove exact loaded owner URL is classified unmanaged-plugin.
    const reconciled = await runHostCmd(host.workRoot, 'reconcile', { sessionId })
    assert.equal(reconciled.restartReason, null, `unexpected restartReason: ${String(reconciled.restartReason)}`)
    const expectedOwnerUrl = pathToFileURL(join(liveInstall.oldRealpath, 'dist', 'host-runtime-owner.mjs')).href
    const ownerPending = (reconciled.pending as Array<{ url?: string; reason?: string }>).find(
      item => item.url === expectedOwnerUrl && item.reason === 'unmanaged-plugin',
    )
    assert.ok(
      ownerPending !== undefined,
      `expected exact unmanaged-plugin pending entry for ${expectedOwnerUrl}, got ${JSON.stringify(reconciled.pending)}`,
    )
    assertAllPrivateServicesIntact(reconciled.facts, baselineFacts, 'after explicit reconcile')

    // §6.4 Settings post-upgrade B='explanatory' -> A='concise' through ConfigEditor, live provider, disk YAML, and Agent-scoped prompt assembly.
    const settingsAfterB = await runHostCmd(host.workRoot, 'settings-set', { sessionId, style: 'explanatory' })
    assert.equal(settingsAfterB.readback, 'explanatory')
    assert.equal(settingsAfterB.live, 'explanatory')
    assert.equal(
      readCanonicalResponseStyleFromPatchYaml(settingsAfterB.diskPatchRaw),
      'explanatory',
      'canonical pi-tui-preferences row on disk did not persist explanatory for step B',
    )
    assert.match(String(settingsAfterB.assembledStyle ?? ''), /explanatory/iu)

    const settingsAfterA = await runHostCmd(host.workRoot, 'settings-set', { sessionId, style: 'concise' })
    assert.equal(settingsAfterA.readback, 'concise')
    assert.equal(settingsAfterA.live, 'concise')
    assert.equal(
      readCanonicalResponseStyleFromPatchYaml(settingsAfterA.diskPatchRaw),
      'concise',
      'canonical pi-tui-preferences row on disk did not persist concise for step A',
    )
    assert.match(String(settingsAfterA.assembledStyle ?? ''), /concise/iu)

    // Real user /reload-client on Client A while held work and Client B remain live.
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

    // Correlated private Remote read from new Client A: fresh unique query + distinct new Owner peerId.
    let newClientPeerId: string
    try {
      const readBoundary = Date.now()
      await clientA.type(`@${uniquePrefix}`)
      const observedRead = await waitForCondition(
        () => readJsonl(eventsPath).find(
          e => e.kind === 'private-file-ref-list'
            && e.time >= readBoundary
            && e.sessionId === sessionId
            && typeof e.query === 'string' && e.query.startsWith(uniquePrefix.slice(0, 12))
            && typeof e.peerId === 'string' && e.peerId !== ''
            && e.peerId !== warmPeerA
            && e.peerId !== warmPeerB
            && e.principalKind === 'owner'
            && e.resultKind === 'ok'
            && Array.isArray(e.paths)
            && e.paths.some((p: string) => p.includes(uniqueFileName)),
        ),
        'correlated private piTuiFileReferences.list invocation from new Client A',
      )
      newClientPeerId = observedRead.peerId
      await waitForPaintedText(clientA, uniqueFileName, 'new Client A painted private Remote file candidate')
      await clientA.press('Escape')
      await clientA.terminal.write('\x7f'.repeat(120))
      await waitForClearedComposer(clientA, '@active-profile-upgrade-', 'new Client A cleared @ query')
    } finally {
      rmSync(workspaceFile, { force: true })
    }

    // Settle all original in-flight work exactly once:
    // 1) Release held Turn & verify matched durable turn/end completed + original watch done.
    await current.releaseHeldTurn(host)
    const matchedTurnEnd = await waitForCondition(
      () => (hostSessionEvents(current, sessionId) ?? []).find(
        e => e.type === 'turn/end' && e.data?.turn === heldTurnStart.data?.turn,
      ),
      'matched durable turn/end for original held Turn',
    )
    assert.equal(matchedTurnEnd.data?.reason?.kind, 'completed', `held Turn end reason was ${JSON.stringify(matchedTurnEnd.data)}`)
    assert.equal(turnEndCount(current, sessionId), turnEndsBefore + 1, 'held Turn did not settle exactly once')
    assert.equal(userPromptCount(current, sessionId, 'upg:long-turn'), 1, 'held Turn prompt replayed')

    const doneFrame = await waitForCondition(
      () => readJsonl(eventsPath).find(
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
    assert.equal(readJsonl(eventsPath).some(e => e.kind === 'watch-ended' && e.sessionId === sessionId), false, 'watch ended prematurely before stop-watch')
    await runHostCmd(host.workRoot, 'stop-watch', { sessionId })
    await waitForCondition(
      () => readJsonl(eventsPath).find(e => e.kind === 'watch-ended' && e.sessionId === sessionId && e.aborted === true),
      'original terminal progress watch ended cleanly on stop-watch',
    )

    // Verify zero early terminals occurred across live install, HMR, reconcile, Settings, and Client reload.
    const eventsBeforeRelease = readJsonl(eventsPath)
    assert.equal(eventsBeforeRelease.some(e => e.kind === 'job-event' && e.event === 'settled' && e.jobId === originalJobId), false, 'Job settled prematurely before release')
    assert.equal(eventsBeforeRelease.some(e => e.kind === 'subagent-end' && e.childId === originalChildId), false, 'Subagent Child ended prematurely before release')
    assert.equal(eventsBeforeRelease.some(e => e.kind === 'question-settled' && e.sessionId === questionSessionId), false, 'Pending Question settled prematurely before answer')
    assert.equal(eventsBeforeRelease.some(e => e.kind === 'approval-settled'), false, 'Pending Approval settled prematurely before decision')
    assert.equal(existsSync(shellDonePath), false, 'HostUserShell completed prematurely before release')

    // 2) Release held Job & verify exact original jobId completed once with expected output.
    const jobReleasePath = join(current.installation.base.cwd, '.upg-job.release')
    writeFileSync(jobReleasePath, 'release\n', { mode: 0o600 })
    let settledJob: any
    try {
      settledJob = await waitForCondition(
        () => readJsonl(eventsPath).find(
          e => e.kind === 'job-event' && e.event === 'settled' && e.jobId === originalJobId,
        ),
        'original background Job settled',
      )
    } finally {
      rmSync(jobReleasePath, { force: true })
    }
    assert.equal(settledJob.status, 'completed', `original Job status was ${String(settledJob.status)}`)
    assert.match(String(settledJob.output ?? ''), /upg-job-done/u, 'original Job output missing upg-job-done')

    // 3) Release held Child & verify official subagent-end terminal + child durable completion + parent durable tool/result & turn/end.
    writeFileSync(join(host.workRoot, 'child.release'), 'release\n', { mode: 0o600 })
    await waitForCondition(
      () => readJsonl(eventsPath).find(e => e.kind === 'child-stream-released' && e.sessionId === originalChildSessionId),
      'original subagent child released',
    )
    const endedSubagent = await waitForCondition(
      () => readJsonl(eventsPath).find(e => e.kind === 'subagent-end' && e.childId === originalChildId),
      'official subagent-end terminal for original child',
    )
    assert.equal(endedSubagent.runId, originalChildRunId, 'subagent-end runId mismatch')
    assert.notEqual(endedSubagent.stopReason, 'aborted', 'subagent-end was aborted')
    assert.notEqual(endedSubagent.stopReason, 'error', 'subagent-end errored')
    await waitForCondition(
      () => (hostSessionEvents(current, originalChildId) ?? []).filter(
        e => e.type === 'assistant/message' && JSON.stringify(e).includes('upg-child-answer'),
      ).length === 1,
      'durable child Session assistant/message with upg-child-answer',
    )
    const childTurnEnd = await waitForCondition(
      () => (hostSessionEvents(current, originalChildId) ?? []).find(e => e.type === 'turn/end'),
      'durable child Session turn/end',
    )
    assert.equal(childTurnEnd.data?.reason?.kind, 'completed', `child turn/end reason was ${JSON.stringify(childTurnEnd.data?.reason)}`)
    const parentChildToolResult = await waitForCondition(
      () => (hostSessionEvents(current, childParentSessionId) ?? []).find(
        e => e.type === 'tool/result' && String(e.data?.message?.toolCallId ?? '').includes('upg-child-'),
      ),
      'durable parent Session subagent tool/result',
    )
    assert.notEqual(parentChildToolResult.data?.message?.isError, true, 'parent subagent tool/result errored')
    const parentChildTurnEnd = await waitForCondition(
      () => (hostSessionEvents(current, childParentSessionId) ?? []).find(e => e.type === 'turn/end'),
      'durable parent Session turn/end after subagent',
    )
    assert.equal(parentChildTurnEnd.data?.reason?.kind, 'completed')
    await waitForPaintedText(clientChild, 'upg-child-delegated', 'parent Session settled after subagent child completed')

    // 4) Answer Pending Question on original sessionId/callId & verify durable tool/result + turn/end.
    await clientQuestion.type('1')
    await waitForPaintedText(clientQuestion, 'Review your answer before submit', 'Question review prompt')
    await clientQuestion.press('Enter')
    await waitForCondition(
      () => readJsonl(eventsPath).find(e => e.kind === 'question-settled' && e.sessionId === questionSessionId),
      'original pending Question settled',
    )
    const questionToolResult = await waitForCondition(
      () => (hostSessionEvents(current, questionSessionId) ?? []).find(
        e => e.type === 'tool/result' && String(e.data?.message?.toolCallId) === originalQuestionCallId,
      ),
      'durable Question tool/result for original callId',
    )
    assert.notEqual(questionToolResult.data?.message?.isError, true, 'Question tool/result errored')
    const questionTurnEnd = await waitForCondition(
      () => (hostSessionEvents(current, questionSessionId) ?? []).find(e => e.type === 'turn/end'),
      'durable Question Session turn/end',
    )
    assert.equal(questionTurnEnd.data?.reason?.kind, 'completed')
    await waitForPaintedText(clientQuestion, 'upg-question-settled', 'Question Session settled')

    // 5) Approve Pending Approval matching waterfall callId separately from durable requestId, plus durable tool/result + turn/end + marker.
    await clientApproval.type('y')
    const settledApproval = await waitForCondition(
      () => readJsonl(eventsPath).find(
        e => e.kind === 'approval-settled'
          && e.outcome === 'allowed-once'
          && (originalApprovalWaterfallCallId === null || e.callId === originalApprovalWaterfallCallId),
      ),
      'original pending Approval settled',
    )
    assert.equal(settledApproval.outcome, 'allowed-once', `unexpected approval outcome: ${String(settledApproval.outcome)}`)
    const approvalDecided = await waitForCondition(
      () => (hostSessionEvents(current, approvalSessionId) ?? []).find(
        e => e.type === 'approval/decided' && String(e.data?.id) === originalApprovalRequestId,
      ),
      'durable approval/decided for original request id',
    )
    assert.equal(approvalDecided.data?.outcome, 'allowed-once', 'durable approval/decided outcome mismatch')
    const approvalMarkerPath = join(host.workRoot, 'upg-approval.marker')
    await waitForCondition(
      () => existsSync(approvalMarkerPath) && readFileSync(approvalMarkerPath, 'utf8') === 'upg-approval-ok',
      'approved command wrote upg-approval.marker',
    )
    const approvalToolResult = await waitForCondition(
      () => (hostSessionEvents(current, approvalSessionId) ?? []).find(
        e => e.type === 'tool/result' && String(e.data?.message?.toolCallId ?? '').includes('upg-approval-'),
      ),
      'durable Approval tool/result',
    )
    assert.notEqual(approvalToolResult.data?.message?.isError, true, 'Approval tool/result errored')
    const approvalTurnEnd = await waitForCondition(
      () => (hostSessionEvents(current, approvalSessionId) ?? []).find(e => e.type === 'turn/end'),
      'durable Approval Session turn/end',
    )
    assert.equal(approvalTurnEnd.data?.reason?.kind, 'completed')
    await waitForPaintedText(clientApproval, 'upg-approval-settled', 'Approval Session settled')

    // 6) Release held private HostUserShell.run (`!`) subprocess & verify normal completion without cancellation/replay.
    writeFileSync(shellReleasePath, 'release\n', { mode: 0o600 })
    try {
      await waitForCondition(
        () => existsSync(shellDonePath) && readFileSync(shellDonePath, 'utf8') === 'done',
        'original private HostUserShell.run subprocess wrote .upg-shell.done after upgrade',
      )
      await waitForHostSessionEventAfter(
        current,
        jobSessionId,
        jobEventsBeforeShell,
        event => event.type === 'user/message' && JSON.stringify(event).includes('upg-shell-done'),
        'durable user/message carrying original HostUserShell.run output',
      )
      const shellTurnEnd = await waitForHostSessionEventAfter(
        current,
        jobSessionId,
        jobEventsBeforeShell,
        event => event.type === 'turn/end',
        'durable turn/end after HostUserShell.run output',
      )
      assert.equal(shellTurnEnd.data?.reason?.kind, 'completed')
      assert.equal(
        (hostSessionEvents(current, jobSessionId) ?? []).filter(
          event => event.type === 'user/message' && JSON.stringify(event).includes('upg-shell-done'),
        ).length,
        1,
        'HostUserShell.run output replayed in durable Session',
      )
    } finally {
      rmSync(shellStartedPath, { force: true })
      rmSync(shellReleasePath, { force: true })
      rmSync(shellDonePath, { force: true })
    }

    // Final single-terminal cardinality assertions for all original in-flight work.
    const finalEvents = readJsonl(eventsPath)
    assert.equal(finalEvents.filter(e => e.kind === 'job-event' && e.event === 'settled' && e.jobId === originalJobId).length, 1, 'original Job settled more than once')
    assert.equal(finalEvents.filter(e => e.kind === 'subagent-end' && e.childId === originalChildId).length, 1, 'original Subagent Child ended more than once')
    assert.equal(finalEvents.filter(e => e.kind === 'question-settled' && e.sessionId === questionSessionId).length, 1, 'original Pending Question settled more than once')
    assert.equal(
      finalEvents.filter(e => e.kind === 'approval-settled' && (originalApprovalWaterfallCallId === null || e.callId === originalApprovalWaterfallCallId)).length,
      1,
      'original Pending Approval waterfall settled more than once',
    )
    assert.equal(
      (hostSessionEvents(current, approvalSessionId) ?? []).filter(e => e.type === 'approval/decided' && String(e.data?.id) === originalApprovalRequestId).length,
      1,
      'original Pending Approval durable decision recorded more than once',
    )

    // New Client A submits a post-reload Turn (no replay of earlier prompts).
    const eventsBeforePostReload = (hostSessionEvents(current, sessionId) ?? []).length
    await clientA.submit('upg:post-reload')
    await waitForHostSessionEventAfter(
      current,
      sessionId,
      eventsBeforePostReload,
      event => event.type === 'turn/end',
      'post-reload Turn settled on new Client A',
    )
    await waitForPaintedText(clientA, 'upg-post-reload-answer', 'new Client A painted post-reload answer')
    assert.equal(userPromptCount(current, sessionId, 'upg:long-turn'), 1, 'held prompt replayed after post-reload Turn')

    // Final post-settlement continuity check on root owner + all 12 private services + child subtree.
    const postSettlementFacts = await runHostCmd(host.workRoot, 'snapshot', { sessionId })
    assertAllPrivateServicesIntact(postSettlementFacts, baselineFacts, 'post-settlement continuity check')

    // Close Clients, explicitly stop OLD Host, then start NEW Host (no reinstall) and verify adoption + fresh work.
    await clientApproval.close()
    await clientQuestion.close()
    await clientChild.close()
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
    const eventsBeforeAdoptedFresh = (hostSessionEvents(current, sessionId) ?? []).length
    await adoptClient.submit('upg:adopted-fresh')
    await waitForHostSessionEventAfter(
      current,
      sessionId,
      eventsBeforeAdoptedFresh,
      event => event.type === 'turn/end',
      'fresh Turn settled on explicitly adopted NEW Host',
    )
    await waitForPaintedText(adoptClient, 'upg-adopted-fresh-answer', 'NEW Host completed fresh Turn after adoption')

    await adoptClient.close()
    await current.stopHost(newHost)
    await current.finish()

    console.log('ACTIVE_PROFILE_UPGRADE_EVIDENCE', JSON.stringify({
      sceneId: current.sceneId,
      finalized: true,
      oldVersion: current.pair.old.version,
      oldSha256: current.pair.old.sha256,
      newVersion: current.pair.new.version,
      newSha256: current.pair.new.sha256,
      targetDshVersion: current.pair.targetDshVersion,
      oldHostBuildId: host.buildId,
      newHostBuildId: newHost.buildId,
      oldHostInstanceId: hostIdentity.instanceId,
      newHostInstanceId: newStatus.localHost.instanceId,
      mappingMode,
      oldRealpath: liveInstall.oldRealpath,
      newRealpath: liveInstall.newRealpath,
      ownerFiberUid: baselineFacts.ownerFiberUid,
      childFiberCount: baselineFacts.childFiberCount,
      ownerStatusTransitions: postSettlementFacts.ownerStatusTransitions,
      childStatusTransitions: postSettlementFacts.childStatusTransitions,
      controlStatusTransitions: postSettlementFacts.controlStatusTransitions,
      preferencesProviderRotated: `${String(baselineFacts.preferencesProviderId)} -> ${String(naturalFacts.preferencesProviderId)}`,
      settingsRoundtrip: `${String(settingsBeforeA.live)} -> ${String(settingsAfterB.live)} -> ${String(settingsAfterA.live)}`,
      reconcilePendingCount: reconciled.pending.length,
      heldTurn: { sessionId, attempt: heldTurnEvent.attempt, turn: heldTurnStart.data?.turn, endReason: matchedTurnEnd.data?.reason?.kind },
      originalJobId,
      originalChild: { childId: originalChildId, runId: originalChildRunId, stopReason: endedSubagent.stopReason ?? null },
      originalQuestionCallId,
      originalApproval: { waterfallCallId: originalApprovalWaterfallCallId, durableRequestId: originalApprovalRequestId },
      hostUserShellCompleted: true,
      peers: { warmPeerA, warmPeerB, newClientPeerId },
      reexecPids: { oldPid: aPid, newPid: replacement.pid },
    }))
  })
})
