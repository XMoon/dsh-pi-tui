/**
 * Split-process business anchor: Subagent settings partial namespace commit,
 * higher-layer home-patch refusal on Selection, stale-revision refusal on a
 * competing Client, and official staged Reset to inherited on Limits.
 *
 * Evidence is the real Settings → Agent → Subagent settings surface over two
 * authenticated PTY Clients, the isolated DSH_HOME overlay, and the profile
 * USER `cordis.patch.yml` sink.
 */

import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'
import { parse as parseYaml } from 'yaml'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

const LIMITS_NS = 'subagent'
const SELECTION_NS = 'subagent-model-selection-settings'
const SAVED_ROUTE = { provider: 'fr5a-saved-provider', model: 'fr5a-saved-model' }

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const cwd = join(scene.workDir, 'subagent-settings-workspace')
  const home = join(scene.workDir, `${label}-home`)
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

function profileUserConfig(profileDir: string, namespace: string): Record<string, any> | undefined {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) return undefined
  const rows = parseYaml(readFileSync(patchPath, 'utf8'))
  if (!Array.isArray(rows)) return undefined
  return rows.filter(row => row?.id === namespace && row.config !== undefined).at(-1)?.config as Record<string, any> | undefined
}

async function waitForFrame(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: timed out; tail=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

async function selectDownUntil(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  limit = 20,
): Promise<string> {
  for (let step = 0; step < limit; step += 1) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    await client.press('Down')
    await waitForFrame(client, next => next !== frame || predicate(next), `${label} step ${String(step)}`, 2_000)
      .catch(() => {})
  }
  const finalFrame = await client.text()
  if (predicate(finalFrame)) return finalFrame
  throw new Error(`${label}: target never selected; tail=${JSON.stringify(finalFrame.slice(-2000))}`)
}

async function openSubagentSettings(client: SplitProcessClient, label: string): Promise<string> {
  await waitForFrame(client, frame => frame.includes('❯'), `${label} composer seat`, 60_000)
  await client.press('Ctrl+U')
  await client.submit('/settings')
  await waitForFrame(client, frame => frame.includes('Settings · Categories'), `${label} Settings root`)
  await selectDownUntil(client, frame => /^\s*> Agent\b/mu.test(frame), `${label} Agent category`)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Settings · Agent · Rows'), `${label} Agent rows`)
  await selectDownUntil(client, frame => /^.*> Subagent settings\b/mu.test(frame), `${label} Subagent row`)
  await client.press('Enter')
  return await waitForFrame(
    client,
    frame => /Settings · Agent · Subagent settings[\s\S]*> Maximum depth[\s\S]*Model selection/u.test(frame),
    `${label} Subagent settings loaded`,
  )
}

const BROWSE_LABEL: Record<string, string> = {
  'Maximum recursion depth': 'Maximum depth',
  'Subagent parallelism limit': 'Parallelism',
}

async function focusField(client: SplitProcessClient, fieldLabel: string, where: string): Promise<string> {
  const visible = BROWSE_LABEL[fieldLabel] ?? fieldLabel
  const pattern = new RegExp(`> ${visible.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\b`, 'mu')
  return await selectDownUntil(client, frame => pattern.test(frame), where, 8)
}

async function stageNumber(client: SplitProcessClient, fieldLabel: string, value: string, where: string): Promise<void> {
  await focusField(client, fieldLabel, where)
  await client.press('Enter')
  await waitForFrame(
    client,
    frame => frame.includes(`Edit ${fieldLabel}`) && frame.includes('Value:') && frame.includes('Stage [Enter]'),
    `${where} input opened`,
  )
  await client.press('Ctrl+U')
  await waitForFrame(client, frame => /Value:\s*(?:number|\s*$)/mu.test(frame), `${where} cleared input`, 5_000)
    .catch(() => {})
  await client.type(value)
  await waitForFrame(
    client,
    frame => frame.includes(`Value: ${value}`) && frame.includes('Stage [Enter]'),
    `${where} typed value and Stage action`,
  )
  await client.press('Enter')
  const staged = await waitForFrame(client, frame => /unsaved change/u.test(frame), `${where} staged`)
  expect(staged).toContain('Save [S]')
}

async function stageEnabled(client: SplitProcessClient, where: string): Promise<void> {
  await focusField(client, 'Enabled', `${where} Enabled`)
  await client.press('Enter')
  await waitForFrame(client, frame => /> Enabled\s+On\b/u.test(frame), `${where} Enabled On staged`)
  const staged = await waitForFrame(client, frame => /unsaved changes/u.test(frame), `${where} staged selection`)
  expect(staged).toContain('Save [S]')
}

async function dismissSettings(client: SplitProcessClient, label: string): Promise<void> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const frame = await client.text()
    if (!/Settings ·/u.test(frame)) return
    if (/Discard and leave loses staged values\.|Leaving does not undo them\.|Save is unavailable until you refresh and review\.|Save keeps you here\./u.test(frame)) {
      await waitForFrame(client, f => /Discard(?: and leave)? \[D\]|Leave anyway \[D\]/u.test(f), `${label} leave action`, 15_000)
      await client.type('d')
      await waitForFrame(client, next => next !== frame, `${label} after discard`, 3_000).catch(() => {})
    } else {
      await client.press('Escape')
      await waitForFrame(client, next => next !== frame || !/Settings ·/u.test(next), `${label} Esc ${String(attempt)}`, 3_000).catch(() => {})
    }
  }
  if (/Settings ·/u.test(await client.text())) {
    throw new Error(`${label}: Settings surface did not close`)
  }
}

async function exitClientNormally(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  await dismissSettings(client, `${label} dismiss settings`)
  await waitForFrame(client, frame => frame.includes('❯'), `${label} composer before exit`, 60_000)
  await client.press('Ctrl+U')
  await client.submit('/exit')
  expect(await client.close()).toEqual({ code: 0, signal: null })
}

async function assertSameHost(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  before: Record<string, any> | undefined,
  label: string,
): Promise<void> {
  const current = (await scene.hostStatus(host)).localHost
  expect(current?.instanceId, `${label}: Host instanceId changed`).toBe(before?.instanceId)
  expect(current?.hostPid, `${label}: Host PID changed`).toBe(before?.hostPid)
  if (process.platform === 'darwin') {
    expect(current?.hostKernelIdentity?.uniqueId, `${label}: Host kernel uniqueId changed`)
      .toBe(before?.hostKernelIdentity?.uniqueId)
  } else {
    expect(current?.hostStarttime, `${label}: Host kernel starttime changed`).toBe(before?.hostStarttime)
  }
}

test('commits writable subagent limits without overriding a higher-layer selection or a stale Client', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  const uiClients: SplitProcessClient[] = []
  try {
    // Preboot home overlay: forces higher-layer refusal on Selection only,
    // leaving Limits writable through the profile USER patch.
    const homePatch = join(scene.installation.dshHome, 'cordis.patch.yml')
    expect(existsSync(homePatch)).toBe(false)
    writeFileSync(homePatch, [
      `- id: ${SELECTION_NS}`,
      '  config:',
      '    enabled: false',
      '    allowedModels:',
      `      - provider: ${SAVED_ROUTE.provider}`,
      `        model: ${SAVED_ROUTE.model}`,
      '',
    ].join('\n'), { mode: 0o600, flag: 'wx' })
    chmodSync(homePatch, 0o600)
    const homePatchHashBefore = sha256File(homePatch)

    const idsBefore = new Set(await scene.sessionIds())
    const logCountBefore = scene.hostSessionLogCount()

    const host = await scene.startHost()
    const hostFacts = (await scene.hostStatus(host)).localHost

    const clientA = await scene.startClient({
      label: 'subagent-settings-a',
      ...clientDirectories(scene, 'subagent-settings-a'),
    })
    uiClients.push(clientA)
    const clientB = await scene.startClient({
      label: 'subagent-settings-b',
      ...clientDirectories(scene, 'subagent-settings-b'),
    })
    uiClients.push(clientB)
    expect(clientA.ready.sessionOpen).toBe(false)
    expect(clientB.ready.sessionOpen).toBe(false)
    expect(clientA.ready.businessPid).not.toBe(clientB.ready.businessPid)

    // ── 1. Both Clients open Subagent settings and stage competing drafts ───
    const aInitialFrame = await openSubagentSettings(clientA, 'subagent A')
    const initialDepthMatch = /> Maximum depth\s+(\d+)/u.exec(aInitialFrame)
    if (initialDepthMatch === null) {
      throw new Error(`subagent-settings STOP: could not read baseline Maximum depth from frame`)
    }
    const baselineDepth = Number(initialDepthMatch[1])
    const candidates = [2, 3, 1].filter(value => value !== baselineDepth)
    if (candidates.length < 2) {
      throw new Error(`subagent-settings STOP: no two distinct valid depth candidates for baseline ${String(baselineDepth)}`)
    }
    const aDepth = candidates[0]!
    const bDepth = candidates[1]!

    expect(profileUserConfig(scene.installation.profileDir, LIMITS_NS)).toBeUndefined()
    expect(profileUserConfig(scene.installation.profileDir, SELECTION_NS)).toBeUndefined()

    await stageNumber(clientA, 'Maximum recursion depth', String(aDepth), 'subagent A stage')
    await openSubagentSettings(clientB, 'subagent B')
    await stageNumber(clientB, 'Maximum recursion depth', String(bDepth), 'subagent B stage depth')
    await stageEnabled(clientB, 'subagent B stage enabled')

    // Local staging writes nothing to profile USER or home overlay.
    expect(profileUserConfig(scene.installation.profileDir, LIMITS_NS)).toBeUndefined()
    expect(profileUserConfig(scene.installation.profileDir, SELECTION_NS)).toBeUndefined()
    expect(sha256File(homePatch)).toBe(homePatchHashBefore)

    // ── 2. Client B saves once: Limits commits, Selection refused by overlay ─
    await clientB.type('s')
    const bAfterSave = await waitForFrame(
      clientB,
      frame => /Limits: Saved[\s\S]*Selection: Could not confirm save/u.test(frame),
      'subagent B partial namespace settlement',
    )
    expect(profileUserConfig(scene.installation.profileDir, LIMITS_NS)).toEqual({ maxDepth: bDepth })
    expect(profileUserConfig(scene.installation.profileDir, SELECTION_NS)).toBeUndefined()
    expect(sha256File(homePatch)).toBe(homePatchHashBefore)

    // Verify the exact higher-layer refusal inside the Detail region only.
    const bLines = bAfterSave.split('\n')
    const statusIndex = bLines.findIndex(line => line.includes('Selection: Could not confirm save'))
    expect(statusIndex).toBeGreaterThanOrEqual(0)
    const statusColumn = bLines[statusIndex]!.indexOf('Selection:')
    expect(statusColumn).toBeGreaterThanOrEqual(0)
    const refusalRegion = bLines
      .slice(statusIndex, Math.min(bLines.length, statusIndex + 8))
      .map(line => line.slice(statusColumn).trimEnd())
      .join(' ')
      .replace(/\s+/gu, ' ')
    expect(refusalRegion).toContain('is overridden by a home patch or command-line overlay')

    // ── 3. Stale Client A cannot overwrite B's committed Limits ─────────────
    const aStagedBefore = await waitForFrame(
      clientA,
      frame => /Settings · Agent · Subagent settings/u.test(frame)
        && new RegExp(`Maximum depth\\s+${String(aDepth)}\\b`, 'u').test(frame)
        && new RegExp(`(?:Current|Last confirmed):\\s+${String(baselineDepth)}\\s+·\\s+Unsaved`, 'u').test(frame),
      'subagent A staged frame before stale save',
    )
    let aAfterStale = aStagedBefore
    if (aStagedBefore.includes('Save [S]')) {
      await clientA.type('s')
      aAfterStale = await waitForFrame(
        clientA,
        frame => /Last-known|Could not save|refresh to review/u.test(frame),
        'subagent A stale-revision refusal',
      )
    } else {
      expect(aAfterStale).toMatch(/Last-known|refresh to review/u)
    }
    // A must preserve its staged draft against the prior confirmed baseline,
    // never silently rebasing to B's winner or claiming a saved write.
    expect(aAfterStale).toMatch(new RegExp(`Maximum depth\\s+${String(aDepth)}\\b`, 'u'))
    expect(aAfterStale).toMatch(new RegExp(`Last confirmed:\\s+${String(baselineDepth)}\\b|Could not save|refresh to review`, 'u'))
    expect(aAfterStale).not.toMatch(/Limits:\s+Saved/u)
    expect(profileUserConfig(scene.installation.profileDir, LIMITS_NS)?.maxDepth).toBe(bDepth)
    expect(profileUserConfig(scene.installation.profileDir, SELECTION_NS)).toBeUndefined()
    expect(sha256File(homePatch)).toBe(homePatchHashBefore)

    // ── 4. Fresh re-entry on B: staged Reset to inherited on writable Limits ─
    // Leave B's unconfirmed Selection draft cleanly back to Agent Rows, then
    // freshly re-enter Subagent settings to verify Limits=bDepth and reset it.
    await clientB.press('Escape')
    await waitForFrame(
      clientB,
      frame => /Discard(?: and leave)? \[D\]|Leave anyway \[D\]/u.test(frame),
      'subagent B discard unconfirmed selection draft',
    )
    await clientB.type('d')
    await waitForFrame(clientB, frame => frame.includes('Settings · Agent · Rows'), 'subagent B retired to Agent rows')
    await selectDownUntil(clientB, frame => /^.*> Subagent settings\b/mu.test(frame), 'subagent B re-entry row')
    await clientB.press('Enter')
    const freshBFrame = await waitForFrame(
      clientB,
      frame => new RegExp(`Settings · Agent · Subagent settings[\\s\\S]*> Maximum depth\\s+${String(bDepth)}\\b[\\s\\S]*Enabled\\s+Off\\b`, 'u').test(frame),
      'subagent B fresh re-entry readback',
    )
    expect(freshBFrame).toContain('Model selection')
    const siblingMatch = /Parallelism\s+(\d+)/u.exec(freshBFrame)
    if (siblingMatch === null) {
      throw new Error(`subagent-settings STOP: could not read sibling Parallelism from fresh re-entry frame`)
    }
    const siblingParallelismBefore = Number(siblingMatch[1])
    const limitsBeforeReset = profileUserConfig(scene.installation.profileDir, LIMITS_NS) ?? {}
    const siblingUserBefore = Object.fromEntries(
      Object.entries(limitsBeforeReset).filter(([key]) => key !== 'maxDepth'),
    )

    // Open Advanced disclosure on Maximum depth, read actual inherited value,
    // stage Reset, verify profile unchanged before Save, then Save once.
    await clientB.type('?')
    const advancedFrame = await waitForFrame(
      clientB,
      frame => /Reset to inherited…/u.test(frame) && /Inherited\s+\d+/u.test(frame),
      'subagent B Maximum depth Advanced disclosure',
    )
    const inheritedMatch = /Inherited\s+(\d+)/u.exec(advancedFrame)
    expect(inheritedMatch).not.toBeNull()
    const inheritedDepth = Number(inheritedMatch![1])

    await clientB.type('x')
    await waitForFrame(
      clientB,
      frame => /Reset staged/u.test(frame) && /unsaved change/u.test(frame),
      'subagent B Reset staged',
    )
    // Staged reset must not write until the explicit group Save.
    expect(profileUserConfig(scene.installation.profileDir, LIMITS_NS)?.maxDepth).toBe(bDepth)

    await clientB.type('s')
    const bAfterReset = await waitForFrame(
      clientB,
      frame => /Limits: Saved/u.test(frame)
        && new RegExp(`Maximum depth\\s+${String(inheritedDepth)}\\b`, 'u').test(frame),
      'subagent B Reset saved and read back inherited',
    )
    expect(bAfterReset).toMatch(new RegExp(`Parallelism\\s+${String(siblingParallelismBefore)}\\b`, 'u'))
    const limitsAfterReset = profileUserConfig(scene.installation.profileDir, LIMITS_NS)
    expect(
      limitsAfterReset?.maxDepth === undefined || limitsAfterReset.maxDepth === inheritedDepth,
    ).toBe(true)
    const siblingUserAfter = Object.fromEntries(
      Object.entries(limitsAfterReset ?? {}).filter(([key]) => key !== 'maxDepth'),
    )
    expect(siblingUserAfter).toEqual(siblingUserBefore)
    expect(profileUserConfig(scene.installation.profileDir, SELECTION_NS)).toBeUndefined()
    expect(sha256File(homePatch)).toBe(homePatchHashBefore)

    // ── 5. Graceful exit, Host identity intact, zero Sessions created ───────
    await assertSameHost(scene, host, hostFacts, 'after all subagent settings writes')
    await exitClientNormally(clientA, 'subagent-settings-a')
    await exitClientNormally(clientB, 'subagent-settings-b')
    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    await scene.stopHost(host)
  } catch (error) {
    testError = error
    throw error
  } finally {
    const teardownErrors: Error[] = []
    for (const client of [...uiClients].reverse()) {
      if (client.closed) continue
      try {
        await dismissSettings(client, `${client.label} teardown`)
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
          'the subagent-settings business test failed and its Scene cleanup also failed')
      }
      throw new AggregateError(teardownErrors,
        'the subagent-settings business test passed but its Scene cleanup failed')
    }
  }
})
