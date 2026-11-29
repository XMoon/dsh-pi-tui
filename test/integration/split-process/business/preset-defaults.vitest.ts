/**
 * Split-process business anchor: preset default persistence across a real Host
 * restart.
 *
 * The evidence is the product's own `/preset` picker, the real Host Config
 * writer and roster readback, the durable `agent-preset/selected` Session event
 * and a cold start of the SAME installed Profile. No configuration file is
 * written by the test and no picker label is treated as the write authority.
 */

import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

const TARGET_PRESET = 'minimal'
const TARGET_ROW = 'Minimal mode (minimal)'

async function frameText(client: SplitProcessClient): Promise<string> {
  return await client.text()
}

async function waitForFrame(
  client: SplitProcessClient,
  text: string,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await frameText(client)
    if (frame.includes(text)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the current frame never showed ${JSON.stringify(text)}; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

async function waitForFrameGone(
  client: SplitProcessClient,
  text: string,
  label: string,
  timeoutMs = 120_000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    const frame = await frameText(client)
    if (!frame.includes(text)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: ${JSON.stringify(text)} stayed on the current frame for ${String(timeoutMs)}ms`)
    }
    await sleep(50)
  }
}

/** One row containing `fact` from the CURRENT painted frame. */
function rowWith(frame: string, fact: string, label: string): string {
  const row = frame.split('\n').find(value => value.includes(fact))
  if (row === undefined) throw new Error(`${label}: no current row carries ${JSON.stringify(fact)}`)
  return row
}

async function openCatalog(client: SplitProcessClient, label: string): Promise<void> {
  await closeCatalog(client, `${label} previous catalog`)
  await client.press('Ctrl+U')
  await client.submit('/preset')
  await waitForFrame(client, 'Agent presets', `${label} catalog opened`)
  await waitForFrame(client, 'Standard mode (standard)', `${label} live roster`)
  await waitForFrameGone(client, 'Loading agent presets', `${label} roster hydrated`)
}

async function closeCatalog(client: SplitProcessClient, label: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!(await frameText(client)).includes('Agent presets')) return
    await client.press('Escape')
    await sleep(250)
  }
  if ((await frameText(client)).includes('Agent presets')) {
    throw new Error(`${label}: the preset catalog survived the Esc ladder`)
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/** Test-owned teardown of the real preset UI before the Client leaves. */
async function dismissSplitUi(client: SplitProcessClient): Promise<void> {
  if (client.closed) return
  const state = await client.state().catch(() => undefined)
  if (state !== undefined && state.exited) return
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const frame = await client.text().catch(() => '')
    if (!frame.includes('Agent presets')) break
    await client.press('Escape')
    await sleep(200)
  }
  await client.press('Ctrl+U')
  await sleep(100)
}

async function waitForReleaseFile(path: string, timeoutMs: number): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (existsSync(path)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`the external sibling release ${path} never appeared`)
    }
    await sleep(100)
  }
}

async function waitForNotice(client: SplitProcessClient, notice: string, label: string): Promise<void> {
  const started = Date.now()
  for (;;) {
    const frame = (await frameText(client)).replace(/\s+/gu, ' ')
    if (frame.includes(notice)) return
    if (Date.now() - started >= 120_000) {
      throw new Error(`${label}: the real result notice ${JSON.stringify(notice)} never appeared`)
    }
    await sleep(50)
  }
}

test('persists the preset default, updates the current blank session, and reads it after a cold Host restart', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  const uiClients: SplitProcessClient[] = []
  try {
    const root = scene.workDir
    const workspace = join(root, 'preset-workspace')
    const currentHome = join(root, 'preset-current-home')
    const readbackHome = join(root, 'preset-readback-home')
    for (const directory of [workspace, currentHome, readbackHome]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
    }

    const idsBefore = new Set(await scene.sessionIds())
    const host = await scene.startHost()
    const client = await scene.startClient({ label: 'preset-current', cwd: workspace, home: currentHome })
    uiClients.push(client)
    expect(client.ready.transport).toBe('connected')
    expect(client.ready.surfaceMounted).toBe(true)
    expect(client.ready.sessionOpen).toBe(false)
    expect(client.ready.hostPid).toBe(host.ready.localHost?.hostPid)
    const beforeRestartHost = (await scene.hostStatus(host)).localHost

    // Probe-only sibling window: a second independent real Scene waits at its
    // authenticated Host+Client checkpoint until the external probe releases it.
    const siblingReleaseFile = process.env.SPLIT_VITEST_PROCESS_PROBE_SIBLING_RELEASE
    if (siblingReleaseFile !== undefined && siblingReleaseFile !== '') {
      await scene.report('process-probe-sibling-ready', {
        workerPid: process.pid,
        hostPid: client.ready.hostPid,
        hostInstanceId: client.ready.instanceId,
        clientId: client.clientId,
        clientSessionId: client.sessionId,
        businessPid: client.ready.businessPid,
      })
      await waitForReleaseFile(siblingReleaseFile, 300_000)
      await scene.report('process-probe-sibling-released', { workerPid: process.pid })
    }

    if (process.env.SPLIT_VITEST_PARALLEL_AUDIT_RUN_ID !== undefined
      && process.env.SPLIT_VITEST_PARALLEL_AUDIT_RUN_ID !== '') {
      await scene.parallelReady('preset-defaults', host, client)
      await scene.parallelRelease('preset-defaults')
    }

    // Real baseline: the live Catalog is the authority for the effective
    // default, and a clean profile must NOT already default to the target.
    await openCatalog(client, 'preset baseline')
    const baselineFrame = await frameText(client)
    const defaultRow = rowWith(baselineFrame, '[default]', 'preset baseline')
    expect(defaultRow).toContain('Standard mode (standard)')
    expect(defaultRow).not.toContain(TARGET_ROW)
    expect(rowWith(baselineFrame, TARGET_ROW, 'preset baseline target row')).not.toContain('[default]')
    await closeCatalog(client, 'preset baseline')

    // A real blank Session through `/new`.
    await client.submit('/new')
    const opened = await client.waitForSurfaceStatus(
      record => record.sessionOpen === true && typeof record.openSessionId === 'string',
      'the real blank Session',
    )
    const sessionId = String(opened.openSessionId)
    expect(idsBefore.has(sessionId)).toBe(false)
    await scene.waitForHostSessionHeader(sessionId, 'the real blank Session header')
    const idsAfterNew = await scene.sessionIds()
    expect(idsAfterNew).toContain(sessionId)
    expect(idsAfterNew.filter(id => !idsBefore.has(id))).toEqual([sessionId])
    const selectionBaseline = (scene.sessionEvents(sessionId) ?? [])
      .filter(event => event.type === 'agent-preset/selected').length
    expect((scene.sessionEvents(sessionId) ?? []).some(event => event.type === 'turn/start')).toBe(false)
    expect((await scene.hostStatus(host)).localHost?.instanceId).toBe(beforeRestartHost?.instanceId)

    // The real `Set default` path: picker → target → two real Tab steps →
    // the CURRENT painted `Set default [Enter]` focus → one Enter.
    await openCatalog(client, 'preset set default')
    await waitForFrame(client, 'Use session', 'set default live action label')
    await client.type(TARGET_PRESET)
    await waitForFrame(client, TARGET_ROW, 'set default target filter')
    await client.press('Tab')
    await waitForFrame(client, 'Use session [Enter]', 'the current Use session action focus')
    await client.press('Tab')
    const focusFrame = await waitForFrame(client, 'Set default [Enter]', 'the current Set default action focus')
      .catch(async () => await waitForFrame(client, 'Set [Enter]', 'the current compact Set action focus'))
    if (!focusFrame.includes('Set default [Enter]') && !focusFrame.includes('Set [Enter]')) {
      throw new Error(`preset set default: the current action focus is not Set default; frame=${JSON.stringify(focusFrame.slice(-2000))}`)
    }
    await client.press('Enter')
    await waitForFrameGone(client, 'Agent presets', 'preset catalog closed after the real write')
    await waitForNotice(client, 'current blank session switched to minimal', 'preset set default notice')

    // The settings write has no guaranteed new surface-status event: the
    // durable selection event, the reopened picker and the CURRENT live
    // Client/Host reads below are the evidence, never a historical status match.
    const afterSetState = await client.state()
    expect(afterSetState.exited).toBe(false)
    expect(afterSetState.sessionListed).toBe(true)
    expect((await scene.hostStatus(host)).localHost?.instanceId).toBe(beforeRestartHost?.instanceId)
    expect(await scene.sessionIds()).toEqual(idsAfterNew)

    const selected = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'agent-preset/selected' && event.data?.agentPreset === TARGET_PRESET,
      'the durable agent-preset/selected event',
    )
    expect(selected.data?.agentPreset).toBe(TARGET_PRESET)
    const selectionEvents = (scene.sessionEvents(sessionId) ?? [])
      .filter(event => event.type === 'agent-preset/selected')
    expect(selectionEvents.length).toBe(selectionBaseline + 1)
    expect((scene.sessionEvents(sessionId) ?? []).some(event => event.type === 'turn/start')).toBe(false)

    // The reopened live Catalog reads the switched relationship back from the
    // Host-authoritative Session fact, never from the closed panel's notice.
    await openCatalog(client, 'preset current readback')
    await client.type(TARGET_PRESET)
    await waitForFrame(client, TARGET_ROW, 'current preset target filter')
    expect(rowWith(await frameText(client), TARGET_ROW, 'preset current readback')).toContain('[current]')
    await closeCatalog(client, 'preset current readback')
    await client.press('Ctrl+U')
    await client.submit('/exit')
    expect(await client.close()).toEqual({ code: 0, signal: null })

    // Cold restart of the SAME installed Profile/DSH_HOME: a new real Host
    // instance and kernel birth, the same scope/build and the persisted default.
    await scene.stopHost(host)
    const restarted = await scene.startHost()
    const restartedStatus = await scene.hostStatus(restarted)
    expect(restarted.ready.localHost?.instanceId).not.toBe(beforeRestartHost?.instanceId)
    expect(restarted.ready.localHost?.hostPid).not.toBe(beforeRestartHost?.hostPid)
    expect(restarted.ready.localHost?.scopeId).toBe(scene.scope.scopeId)
    expect(restarted.ready.localHost?.buildId).toBe(scene.scope.buildId)
    if (process.platform === 'darwin') {
      expect(restartedStatus.localHost?.hostKernelIdentity?.uniqueId)
        .not.toBe(beforeRestartHost?.hostKernelIdentity?.uniqueId)
    } else {
      expect(restartedStatus.localHost?.hostStarttime).not.toBe(beforeRestartHost?.hostStarttime)
    }

    const readback = await scene.startClient({ label: 'preset-readback', cwd: workspace, home: readbackHome })
    uiClients.push(readback)
    expect(readback.ready.sessionOpen).toBe(false)
    expect(readback.ready.surfaceMounted).toBe(true)
    expect(readback.ready.hostPid).toBe(restarted.ready.localHost?.hostPid)
    await openCatalog(readback, 'cold restart default readback')
    await readback.type(TARGET_PRESET)
    await waitForFrame(readback, TARGET_ROW, 'cold restart target filter')
    const readbackFrame = await frameText(readback)
    const readbackRow = rowWith(readbackFrame, TARGET_ROW, 'cold restart default readback')
    expect(readbackRow).toContain('[default]')
    // A sessionless Client has no current Session relationship to paint.
    expect(readbackFrame).not.toContain('[current]')
    await closeCatalog(readback, 'cold restart default readback')

    // No extra Session appeared and the old Session's selection was not rewritten.
    expect(await scene.sessionIds()).toEqual(idsAfterNew)
    const persistedSelections = (scene.sessionEvents(sessionId) ?? [])
      .filter(event => event.type === 'agent-preset/selected' && event.data?.agentPreset === TARGET_PRESET)
    expect(persistedSelections.length).toBe(1)
    expect((scene.sessionEvents(sessionId) ?? []).some(event => event.type === 'turn/start')).toBe(false)

    await readback.press('Ctrl+U')
    await readback.submit('/exit')
    expect(await readback.close()).toEqual({ code: 0, signal: null })
    await scene.stopHost(restarted)
  } catch (error) {
    testError = error
    throw error
  } finally {
    const teardownErrors: Error[] = []
    for (const client of [...uiClients].reverse()) {
      try {
        await dismissSplitUi(client)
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
          'the preset-default business test failed and its Scene cleanup also failed')
      }
      throw new AggregateError(teardownErrors,
        'the preset-default business test passed but its Scene cleanup failed')
    }
  }
})

async function waitForFrameMatch(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await frameText(client)
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: timed out waiting for matching frame; tail=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

test('keeps a sessionless pending preset separate from the persisted default and recovers roster reads through Retry', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  const uiClients: SplitProcessClient[] = []
  try {
    const root = scene.workDir
    const workspace = join(root, 'preset-sessionless-workspace')
    const homeA = join(root, 'preset-sessionless-home-a')
    const homeB = join(root, 'preset-sessionless-home-b')
    const homeC = join(root, 'preset-sessionless-home-c')
    for (const directory of [workspace, homeA, homeB, homeC]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
    }

    const idsBefore = new Set(await scene.sessionIds())
    const logCountBefore = scene.hostSessionLogCount()
    const host1 = await scene.startHost()
    const host1Facts = (await scene.hostStatus(host1)).localHost

    const clientA = await scene.startClient({ label: 'preset-sessionless-a', cwd: workspace, home: homeA })
    uiClients.push(clientA)
    expect(clientA.ready.transport).toBe('connected')
    expect(clientA.ready.surfaceMounted).toBe(true)
    expect(clientA.ready.sessionOpen).toBe(false)
    expect(clientA.ready.hostPid).toBe(host1.ready.localHost?.hostPid)

    // ── 1. Bare `/preset` reads the live Host roster with no Session ────────
    await openCatalog(clientA, 'sessionless preset baseline')
    const baseline = await frameText(clientA)
    expect(baseline).toContain('Built-in')
    expect(baseline).toContain('Use next')
    expect(baseline).toContain('Close [Esc]')
    expect(rowWith(baseline, 'Standard mode (standard)', 'sessionless baseline default')).toContain('[default]')
    expect(baseline).not.toContain('[current]')
    expect(baseline).not.toContain('[next session]')
    await closeCatalog(clientA, 'sessionless preset baseline')
    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)

    // ── 2. Explicit `Use next` stages run-local pending (`ptc`) ─────────────
    await openCatalog(clientA, 'sessionless Use next')
    await clientA.type('ptc')
    await waitForFrame(clientA, '(ptc)', 'sessionless Use next target filter')
    await clientA.press('Tab')
    await waitForFrameMatch(
      clientA,
      frame => frame.includes('Use next [Enter]') || frame.includes('Use [Enter]'),
      'sessionless Use next focus',
    )
    await clientA.press('Enter')
    await waitForFrameGone(clientA, 'Agent presets', 'sessionless Use next closed')
    const afterUseFlat = (await frameText(clientA)).replace(/\s+/gu, ' ')
    expect(afterUseFlat).not.toMatch(/preset selection failed:|default preset save:|do not retry/iu)

    await openCatalog(clientA, 'sessionless pending readback')
    const pendingFrame = await frameText(clientA)
    expect(rowWith(pendingFrame, 'Standard mode (standard)', 'default unchanged after Use next')).toContain('[default]')
    await clientA.type('ptc')
    await waitForFrame(clientA, '(ptc)', 'pending readback ptc filter')
    const ptcRow = rowWith(await frameText(clientA), '(ptc)', 'pending readback ptc row')
    expect(ptcRow).toContain('[next session]')
    expect(ptcRow).not.toContain('[default]')
    await closeCatalog(clientA, 'sessionless pending readback')
    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)

    // ── 3. Explicit `Set default` persists `minimal` without clobbering `ptc`
    await openCatalog(clientA, 'sessionless Set default')
    await clientA.type(TARGET_PRESET)
    await waitForFrame(clientA, TARGET_ROW, 'sessionless Set default filter')
    await clientA.press('Tab')
    await waitForFrameMatch(
      clientA,
      frame => frame.includes('Use next [Enter]') || frame.includes('Use [Enter]'),
      'sessionless Set default first Tab',
    )
    await clientA.press('Tab')
    await waitForFrameMatch(
      clientA,
      frame => frame.includes('Set default [Enter]') || frame.includes('Set [Enter]'),
      'sessionless Set default second Tab',
    )
    await clientA.press('Enter')
    await waitForFrameGone(clientA, 'Agent presets', 'sessionless Set default closed')
    const afterDefaultFlat = (await frameText(clientA)).replace(/\s+/gu, ' ')
    expect(afterDefaultFlat).not.toMatch(/preset selection failed:|default preset save:|do not retry/iu)

    await openCatalog(clientA, 'sessionless dual-authority readback')
    const dualFrame = await frameText(clientA)
    const minimalRow = rowWith(dualFrame, TARGET_ROW, 'dual-authority minimal row')
    expect(minimalRow).toContain('[default]')
    expect(minimalRow).not.toContain('[next session]')
    const ptcStillPending = rowWith(dualFrame, '(ptc)', 'dual-authority ptc row')
    expect(ptcStillPending).toContain('[next session]')
    expect(ptcStillPending).not.toContain('[default]')
    await closeCatalog(clientA, 'dual-authority close')
    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)

    // ── 4. Fault Client C: roster-read error + Retry recovery (non-global) ──
    const clientC = await scene.startClient({
      label: 'preset-sessionless-c',
      cwd: workspace,
      home: homeC,
      settingsFault: 'preset-roster-read',
    })
    uiClients.push(clientC)
    expect(clientC.ready.sessionOpen).toBe(false)
    expect(clientC.ready.surfaceMounted).toBe(true)
    expect(clientC.ready.businessPid).not.toBe(clientA.ready.businessPid)
    expect(clientC.presetRosterFailMarkerPath).not.toBeNull()
    const failMarker = clientC.presetRosterFailMarkerPath!
    expect(existsSync(failMarker)).toBe(false)

    writeFileSync(failMarker, '1', { mode: 0o600, flag: 'wx' })
    try {
      await waitForFrame(clientC, '❯', 'fault C composer seat')
      await clientC.press('Ctrl+U')
      await clientC.submit('/preset')
      await waitForFrame(clientC, 'Preset catalog unavailable', 'fault C roster error panel')
      await waitForFrame(clientC, 'Retry', 'fault C Retry action')
      await waitForFrame(clientC, 'Close [Esc]', 'fault C Close action')
      const errorFlat = (await frameText(clientC)).replace(/\s+/gu, ' ')
      expect(errorFlat).toMatch(/agentPresets\/list|roster read/iu)

      // Normal Client A is unaffected by C's per-Client fault marker and keeps
      // both its persisted default and run-local pending chips intact.
      await openCatalog(clientA, 'normal A unaffected during C fault')
      const aDuringFault = await frameText(clientA)
      expect(rowWith(aDuringFault, TARGET_ROW, 'A minimal default during C fault')).toContain('[default]')
      expect(rowWith(aDuringFault, '(ptc)', 'A ptc pending during C fault')).toContain('[next session]')
      await closeCatalog(clientA, 'normal A unaffected close')
    } finally {
      if (existsSync(failMarker)) unlinkSync(failMarker)
    }

    // Recover through the SAME open error panel's explicit Retry action.
    await clientC.press('Tab')
    await waitForFrame(clientC, 'Retry [Enter]', 'fault C Retry focus')
    await clientC.press('Enter')
    await waitForFrame(clientC, 'Standard mode (standard)', 'fault C Retry hydrated roster')
    await waitForFrameGone(clientC, 'Loading agent presets', 'fault C Retry finished loading')
    await waitForFrameGone(clientC, 'Preset catalog unavailable', 'fault C error cleared')
    await closeCatalog(clientC, 'fault C recovered catalog')

    // After C's Retry recovery, A still holds both minimal [default] and ptc
    // [next session], and no Session was created.
    await openCatalog(clientA, 'normal A intact after C retry')
    const aAfterRetry = await frameText(clientA)
    const aMinimalAfter = rowWith(aAfterRetry, TARGET_ROW, 'A minimal default after C retry')
    expect(aMinimalAfter).toContain('[default]')
    expect(aMinimalAfter).not.toContain('[next session]')
    const aPtcAfter = rowWith(aAfterRetry, '(ptc)', 'A ptc pending after C retry')
    expect(aPtcAfter).toContain('[next session]')
    expect(aPtcAfter).not.toContain('[default]')
    await closeCatalog(clientA, 'normal A intact after C retry close')
    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)

    await clientC.press('Ctrl+U')
    await clientC.submit('/exit')
    expect(await clientC.close()).toEqual({ code: 0, signal: null })
    await clientA.press('Ctrl+U')
    await clientA.submit('/exit')
    expect(await clientA.close()).toEqual({ code: 0, signal: null })
    await scene.stopHost(host1)

    // ── 5. Cold Host #2 + fresh Client B: default persists, pending is gone ─
    const host2 = await scene.startHost()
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

    const clientB = await scene.startClient({ label: 'preset-sessionless-b', cwd: workspace, home: homeB })
    uiClients.push(clientB)
    expect(clientB.ready.sessionOpen).toBe(false)
    expect(clientB.ready.surfaceMounted).toBe(true)
    expect(clientB.ready.hostPid).toBe(host2.ready.localHost?.hostPid)

    // Check the UNFILTERED hydrated catalog so both `minimal` and `ptc` rows
    // are visibly audited together (filtering to `minimal` would hide `ptc`).
    await openCatalog(clientB, 'cold Host B readback')
    const coldFrame = await frameText(clientB)
    const coldMinimalRow = rowWith(coldFrame, TARGET_ROW, 'cold Host B minimal row')
    expect(coldMinimalRow).toContain('[default]')
    expect(coldMinimalRow).not.toContain('[next session]')
    expect(coldMinimalRow).not.toContain('[current]')
    const coldPtcRow = rowWith(coldFrame, '(ptc)', 'cold Host B ptc row')
    expect(coldPtcRow).not.toContain('[next session]')
    expect(coldPtcRow).not.toContain('[default]')
    expect(coldPtcRow).not.toContain('[current]')
    expect(coldFrame).not.toContain('[next session]')
    expect(coldFrame).not.toContain('[current]')
    await closeCatalog(clientB, 'cold Host B readback')

    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)

    await clientB.press('Ctrl+U')
    await clientB.submit('/exit')
    expect(await clientB.close()).toEqual({ code: 0, signal: null })
    await scene.stopHost(host2)
  } catch (error) {
    testError = error
    throw error
  } finally {
    const teardownErrors: Error[] = []
    for (const client of [...uiClients].reverse()) {
      try {
        await dismissSplitUi(client)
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
          'the sessionless preset-default business test failed and its Scene cleanup also failed')
      }
      throw new AggregateError(teardownErrors,
        'the sessionless preset-default business test passed but its Scene cleanup failed')
    }
  }
})
