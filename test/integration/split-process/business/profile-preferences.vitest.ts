/**
 * Split-process business anchor: canonical `pi-tui-preferences` writes from
 * authenticated non-PTY Peers, stale-revision conflict, concurrent two-Peer
 * CAS race with single winner, and cold-Host persistence.
 *
 * Evidence is the installed non-PTY Peer entry speaking the official generated
 * `settings.describe` / `settings.mutate` wire, the real profile USER
 * `cordis.patch.yml` sink, and a cold Host restart on the SAME isolated Profile.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from 'vitest'
import { parse as parseYaml } from 'yaml'

import {
  createSplitProcessScene,
  type QualificationClientHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

const CANONICAL_NS = 'pi-tui-preferences'
const RETIRED_NAMESPACES = ['tui-app', 'split-host-pi-tui-runtime'] as const

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function readPatchRows(profileDir: string): Record<string, any>[] {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) return []
  const parsed = parseYaml(readFileSync(patchPath, 'utf8'))
  return Array.isArray(parsed) ? parsed as Record<string, any>[] : []
}

function retiredSnapshot(profileDir: string): Record<string, unknown> {
  const rows = readPatchRows(profileDir)
  const snapshot: Record<string, unknown> = {}
  for (const ns of RETIRED_NAMESPACES) {
    snapshot[ns] = rows.filter(row => row?.id === ns)
  }
  return snapshot
}

function parseJsonRecord(text: unknown, label: string): Record<string, any> {
  if (typeof text !== 'string') {
    throw new Error(`${label}: expected JSON string, got ${typeof text}`)
  }
  return JSON.parse(text) as Record<string, any>
}

async function waitPeerReady(
  scene: SplitProcessScene,
  peer: QualificationClientHandle,
  expectedHostPid: number | undefined,
  expectedInstanceId: string | undefined,
): Promise<Record<string, any>> {
  const ready = await scene.waitEntryRecord(peer, { m4a0: 'ready' })
  expect(ready.phase).toBe('peer-ready')
  expect(ready.mode).toBe('peer')
  expect(ready.hostPid).toBe(expectedHostPid)
  expect(ready.hostInstanceId).toBe(expectedInstanceId)
  return ready
}

async function readPreferences(
  scene: SplitProcessScene,
  peer: QualificationClientHandle,
  requestId: string,
): Promise<{ revision: number; value: Record<string, any>; user: Record<string, any> }> {
  await scene.qualificationControl(peer, {
    op: 'qualification-tui-preferences',
    requestId,
  })
  const record = await scene.waitEntryRecord(peer, {
    m4a0: 'qualification',
    op: 'tui-preferences',
    requestId,
  })
  expect(record.ok).toBe(true)
  expect(record.action).toBe('read')
  expect(record.ns).toBe(CANONICAL_NS)
  expect(typeof record.revision).toBe('number')
  return {
    revision: Number(record.revision),
    value: parseJsonRecord(record.valueText, `${requestId} valueText`),
    user: parseJsonRecord(record.userText, `${requestId} userText`),
  }
}

test('settles canonical preference writes from authenticated Peers and preserves the single CAS winner after restart', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  try {
    const idsBefore = new Set(await scene.sessionIds())
    const logCountBefore = scene.hostSessionLogCount()
    const retiredBefore = retiredSnapshot(scene.installation.profileDir)

    // ── 1. Host #1 + Peer A initial canonical read ──────────────────────────
    const host1 = await scene.startHost()
    const host1Facts = (await scene.hostStatus(host1)).localHost
    expect(host1Facts?.hostPid).toBeGreaterThan(0)

    const [peerA] = await scene.startQualificationClients({ mode: 'peer-preferences' })
    expect(peerA).toBeDefined()
    await waitPeerReady(scene, peerA!, host1Facts?.hostPid, host1Facts?.instanceId)

    const initial = await readPreferences(scene, peerA!, 'prefs-read-initial')
    expect(initial.value.theme).toBe('auto')
    expect(initial.user.theme).toBeUndefined()
    const r0 = initial.revision

    // ── 2. Canonical write + stale-revision conflict ────────────────────────
    await scene.qualificationControl(peerA!, {
      op: 'qualification-tui-preferences',
      requestId: 'prefs-write-theme-dark',
      tuiPreferencesField: 'theme',
      tuiPreferencesValue: 'dark',
      tuiPreferencesRevision: r0,
    })
    const writeDark = await scene.waitEntryRecord(peerA!, {
      m4a0: 'qualification',
      op: 'tui-preferences',
      requestId: 'prefs-write-theme-dark',
    })
    expect(writeDark.ok).toBe(true)
    expect(writeDark.action).toBe('write')
    expect(writeDark.readBack).toBe(true)
    expect(parseJsonRecord(writeDark.valueText, 'writeDark value').theme).toBe('dark')
    expect(parseJsonRecord(writeDark.userText, 'writeDark user').theme).toBe('dark')

    const canonicalAfterDark = readPatchRows(scene.installation.profileDir).find(row => row?.id === CANONICAL_NS)
    expect(canonicalAfterDark).toBeDefined()
    expect(canonicalAfterDark?.insert).toBeUndefined()
    expect(canonicalAfterDark?.config?.theme).toBe('dark')
    expect(retiredSnapshot(scene.installation.profileDir)).toEqual(retiredBefore)
    const patchBytesAfterDark = readFileSync(join(scene.installation.profileDir, 'cordis.patch.yml'), 'utf8')

    // Stale write at the pre-commit revision R0 must fail with the official conflict.
    await scene.qualificationControl(peerA!, {
      op: 'qualification-tui-preferences',
      requestId: 'prefs-write-theme-stale',
      tuiPreferencesField: 'theme',
      tuiPreferencesValue: 'light',
      tuiPreferencesRevision: r0,
    })
    const staleWrite = await scene.waitEntryRecord(peerA!, {
      m4a0: 'qualification',
      op: 'tui-preferences',
      requestId: 'prefs-write-theme-stale',
    })
    expect(staleWrite.ok).toBe(false)
    expect(`${String(staleWrite.errorCode ?? '')} ${String(staleWrite.error ?? '')}`).toMatch(/conflict/iu)

    const afterStale = await readPreferences(scene, peerA!, 'prefs-read-after-stale')
    expect(afterStale.value.theme).toBe('dark')
    expect(afterStale.user.theme).toBe('dark')
    expect(readFileSync(join(scene.installation.profileDir, 'cordis.patch.yml'), 'utf8')).toBe(patchBytesAfterDark)

    // ── 3. Concurrent two-Peer CAS race on the SAME revision R1 ─────────────
    const [peerB] = await scene.startQualificationClients({ mode: 'peer-preferences' })
    expect(peerB).toBeDefined()
    expect(peerB!.entryId).not.toBe(peerA!.entryId)
    expect(peerB!.pid).not.toBe(peerA!.pid)
    await waitPeerReady(scene, peerB!, host1Facts?.hostPid, host1Facts?.instanceId)

    const readA = await readPreferences(scene, peerA!, 'prefs-race-read-a')
    const readB = await readPreferences(scene, peerB!, 'prefs-race-read-b')
    expect(readA.revision).toBe(readB.revision)
    const r1 = readA.revision

    await Promise.all([
      scene.qualificationControl(peerA!, {
        op: 'qualification-tui-preferences',
        requestId: 'prefs-race-write-a',
        tuiPreferencesField: 'footer',
        tuiPreferencesValue: 'compact',
        tuiPreferencesRevision: r1,
      }),
      scene.qualificationControl(peerB!, {
        op: 'qualification-tui-preferences',
        requestId: 'prefs-race-write-b',
        tuiPreferencesField: 'footer',
        tuiPreferencesValue: 'custom',
        tuiPreferencesRevision: r1,
      }),
    ])

    const [raceA, raceB] = await Promise.all([
      scene.waitEntryRecord(peerA!, { m4a0: 'qualification', op: 'tui-preferences', requestId: 'prefs-race-write-a' }),
      scene.waitEntryRecord(peerB!, { m4a0: 'qualification', op: 'tui-preferences', requestId: 'prefs-race-write-b' }),
    ])
    const winners = [raceA, raceB].filter(entry => entry.ok === true)
    const losers = [raceA, raceB].filter(entry => entry.ok === false)
    expect(winners.length).toBe(1)
    expect(losers.length).toBe(1)
    expect(winners[0]!.readBack).toBe(true)
    expect(`${String(losers[0]!.errorCode ?? '')} ${String(losers[0]!.error ?? '')}`).toMatch(/conflict/iu)

    const winnerFooter = String(winners[0]!.requested)
    expect(winnerFooter === 'compact' || winnerFooter === 'custom').toBe(true)

    const settledA = await readPreferences(scene, peerA!, 'prefs-race-settled-a')
    const settledB = await readPreferences(scene, peerB!, 'prefs-race-settled-b')
    expect(settledA.value.footer).toBe(winnerFooter)
    expect(settledA.user.footer).toBe(winnerFooter)
    expect(settledA.value.theme).toBe('dark')
    expect(settledB.value.footer).toBe(winnerFooter)
    expect(settledB.user.footer).toBe(winnerFooter)
    expect(settledB.value.theme).toBe('dark')

    const canonicalAfterRace = readPatchRows(scene.installation.profileDir).find(row => row?.id === CANONICAL_NS)
    expect(canonicalAfterRace?.insert).toBeUndefined()
    expect(canonicalAfterRace?.config?.theme).toBe('dark')
    expect(canonicalAfterRace?.config?.footer).toBe(winnerFooter)
    expect(retiredSnapshot(scene.installation.profileDir)).toEqual(retiredBefore)

    // ── 4. Graceful Peer shutdown + Cold Host #2 readback ───────────────────
    const termA = await scene.finishEntry(peerA!)
    const termB = await scene.finishEntry(peerB!)
    expect(termA.outcome).toBe('normal-exit')
    expect(termA.exit).toEqual({ code: 0, signal: null })
    expect(termB.outcome).toBe('normal-exit')
    expect(termB.exit).toEqual({ code: 0, signal: null })
    await scene.stopHost(host1)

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

    const [peerC] = await scene.startQualificationClients({ mode: 'peer-preferences' })
    expect(peerC).toBeDefined()
    await waitPeerReady(scene, peerC!, host2Facts?.hostPid, host2Facts?.instanceId)

    const cold = await readPreferences(scene, peerC!, 'prefs-cold-read')
    expect(cold.value.theme).toBe('dark')
    expect(cold.user.theme).toBe('dark')
    expect(cold.value.footer).toBe(winnerFooter)
    expect(cold.user.footer).toBe(winnerFooter)

    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)

    const termC = await scene.finishEntry(peerC!)
    expect(termC.outcome).toBe('normal-exit')
    expect(termC.exit).toEqual({ code: 0, signal: null })
    await scene.stopHost(host2)
  } catch (error) {
    testError = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (testError !== undefined) {
        throw new AggregateError([testError, asError(cleanupError)],
          'the profile-preferences business test failed and its Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
})
