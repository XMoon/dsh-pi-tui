/**
 * The profile-owned `pi-tui-web-preferences.autoStart` preference is a
 * next-Host-start fact, never a second runtime authority. This case proves it
 * through the real Settings `Host · Web UI` page across three cold Host
 * generations: saving the preference does not toggle the running Host, the
 * real runtime toggle does not rewrite the preference, and the next cold boot
 * applies exactly the persisted value.
 *
 * Evidence level: the real packed candidate Host, the real Split TUI Settings
 * surface and the official Settings write/read path.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from 'vitest'
import { parse as parseYaml } from 'yaml'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  chooseAutoStart,
  closeWebPage,
  disableWeb,
  enableWeb,
  expectServing,
  leaveToComposer,
  openWebPage,
  readAutoStart,
} from '../../../support/split-process-web-ui.ts'
import { setTimeout as sleep } from 'node:timers/promises'

const PREFERENCE_ROW = 'pi-tui-web-preferences'

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const root = join(scene.workDir, 'clients', label)
  const cwd = join(root, 'cwd')
  const home = join(root, 'home')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

function userPreference(scene: SplitProcessScene): boolean | undefined {
  const path = join(scene.installation.profileDir, 'cordis.patch.yml')
  if (!existsSync(path)) return undefined
  const rows = parseYaml(readFileSync(path, 'utf8'))
  if (!Array.isArray(rows)) return undefined
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    if (row.id !== PREFERENCE_ROW || row.insert !== undefined) continue
    if (row.config === null || typeof row.config !== 'object' || Array.isArray(row.config)) return undefined
    return typeof row.config.autoStart === 'boolean' ? row.config.autoStart : undefined
  }
  return undefined
}

async function closeClient(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  await leaveToComposer(client, `${label} exit`)
  await client.exitGracefully()
  const exit = await client.close()
  expect(exit, `${label} normal exit`).toEqual({ code: 0, signal: null })
}

async function liveWebRows(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  rows: Array<{ id: string }>,
): Promise<Map<string, string | undefined>> {
  const status = await scene.hostStatus(host)
  const entries = new Map((status.entries as Array<Record<string, any>>).map(entry => [entry.id, entry.state]))
  return new Map(rows.map(row => [row.id, entries.get(row.id)]))
}

test('next-host web preference persists independently of current serving state', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  try {
    const declared = await scene.webDeclaredRows()
    expect(declared.length, 'the installed candidate declares no Web rows').toBeGreaterThan(0)
    const idsBefore = await scene.sessionIds()
    const logCountBefore = scene.hostSessionLogCount()

    // ── Generation 1: default Off; saving On never enables the running Host ─
    host = await scene.startHost()
    const firstFresh = await scene.hostStatus(host)
    const firstPid = firstFresh.localHost?.hostPid
    const firstInstance = firstFresh.localHost?.instanceId
    const firstBirth = host.hostBirth ?? host.hostStarttime ?? null
    expect(typeof firstPid, 'generation 1 has no Host PID').toBe('number')
    expect(firstBirth, 'generation 1 has no verifiable Host birth').toBeTruthy()
    expect(userPreference(scene), 'the fresh profile already declared the preference').toBeUndefined()
    const firstOff = await liveWebRows(scene, host, declared)
    expect([...firstOff.values()].every(state => state === 'absent' || state === 'state-4'),
      'the fresh Host mounted a Web row before the preference was applied').toBe(true)

    client = await scene.startClient({ label: 'pref-a', ...clientDirectories(scene, 'pref-a') })
    await openWebPage(client, 'A')
    expect(await readAutoStart(client, 'A'), 'the fresh page did not paint the schema default').toBe('Off (default)')
    await chooseAutoStart(client, true, 'A')
    expect(await readAutoStart(client, 'A'), 'the saved On value did not read back').toBe('On')
    expect(userPreference(scene), 'the real Settings write did not persist autoStart On').toBe(true)
    // Saving the next-start preference never enables the running Host.
    await openWebPage(client, 'A after save')
    expect(await readAutoStart(client, 'A after save'), 'the saved On value was lost').toBe('On')
    const stillDisabled = await scene.webServingFacts(host)
    expect(stillDisabled.indexStatus, 'saving the preference enabled the running Host').not.toBe(200)
    const stable = await scene.hostStatus(host)
    expect(stable.localHost?.instanceId, 'a preference save replaced the Host instance').toBe(firstInstance)
    expect(stable.localHost?.hostPid, 'a preference save replaced the Host PID').toBe(firstPid)

    await closeWebPage(client, 'A')
    await closeClient(client, 'A')
    client = undefined
    await scene.stopHost(host)
    host = undefined

    // ── Generation 2: the saved On value is applied at cold start ─────────
    host = await scene.startHost()
    const secondPid = host.ready.localHost?.hostPid
    const secondInstance = host.ready.localHost?.instanceId
    expect(secondPid, 'generation 2 reused the Host PID').not.toBe(firstPid)
    expect(secondInstance, 'generation 2 reused the Host instance').not.toBe(firstInstance)
    const secondRows = await liveWebRows(scene, host, declared)
    expect([...secondRows.values()].every(state => state === 'active'),
      'the next cold Host did not activate the complete Web roster').toBe(true)
    expect((await scene.webServingFacts(host)).indexStatus, 'the next cold Host did not auto-start serving').toBe(200)

    client = await scene.startClient({ label: 'pref-b', ...clientDirectories(scene, 'pref-b') })
    await openWebPage(client, 'B')
    expect(await readAutoStart(client, 'B'), 'the next cold Host did not retain the On preference').toBe('On')

    // Runtime Disable/Enable under the persisted On never rewrites it.
    await disableWeb(client, 'B disable with On')
    expect(await readAutoStart(client, 'B disabled with On'), 'the runtime disable rewrote the On preference').toBe('On')
    expect(userPreference(scene), 'the runtime disable wrote autoStart').toBe(true)
    expect((await scene.webServingFacts(host)).indexStatus,
      'the runtime disable left the SPA serving').not.toBe(200)
    await enableWeb(client, 'B enable with On')
    await openWebPage(client, 'B enabled with On')
    expect(await readAutoStart(client, 'B enabled with On'), 'the runtime enable rewrote the On preference').toBe('On')
    expect(userPreference(scene), 'the runtime enable wrote autoStart').toBe(true)
    const enabledFacts = await scene.webServingFacts(host)
    expect(enabledFacts.indexStatus, 'the runtime enable did not serve the index').toBe(200)
    expect(enabledFacts.exchangeStatus, 'the runtime enable did not exchange the launch token').toBe(303)

    // ── Saving Off while serving keeps the running Host's final ON ─────────
    await chooseAutoStart(client, false, 'B save Off while serving')
    expect(userPreference(scene), 'the changed Off value was not persisted').toBe(false)
    // The preference save may briefly recompose the running Host; wait for the
    // actual serving/UI to settle instead of issuing a second runtime mutation.
    let recovered = false
    const recoverDeadline = Date.now() + 120_000
    while (Date.now() < recoverDeadline) {
      if ((await scene.webServingFacts(host)).indexStatus === 200) {
        recovered = true
        break
      }
      await sleep(250)
    }
    expect(recovered, 'the running Host did not recover ON after the Off preference save').toBe(true)
    await openWebPage(client, 'B recovered after Off save')
    await expectServing(client, 'Enabled', 'B recovered after Off save')
    expect(await readAutoStart(client, 'B recovered after Off save'), 'the recovery rewrote the preference').toBe('Off')

    // ── Generation 2 keeps its Off preference across runtime toggles ───────
    await disableWeb(client, 'B disable')
    expect(await readAutoStart(client, 'B disabled'), 'the runtime disable rewrote the preference').toBe('Off')
    expect(userPreference(scene), 'the runtime disable wrote autoStart').toBe(false)
    expect((await scene.webServingFacts(host)).indexStatus,
      'the runtime disable left the SPA serving').not.toBe(200)
    await enableWeb(client, 'B re-enable')
    expect(await readAutoStart(client, 'B re-enabled'), 'the runtime re-enable rewrote the preference').toBe('Off')
    expect(userPreference(scene), 'the runtime toggles rewrote autoStart').toBe(false)
    expect((await scene.webServingFacts(host)).indexStatus,
      'the runtime re-enable did not serve the index').toBe(200)
    // The runtime mutations and the preference save kept the SAME Host.
    const stableSecond = await scene.hostStatus(host)
    expect(stableSecond.localHost?.instanceId, 'a runtime toggle replaced the Host instance').toBe(secondInstance)
    expect(stableSecond.localHost?.hostPid, 'a runtime toggle replaced the Host PID').toBe(secondPid)
    await closeClient(client, 'B')
    client = undefined
    await scene.stopHost(host)
    host = undefined

    // ── Generation 3: the saved Off value is applied at cold start ────────
    host = await scene.startHost()
    const thirdPid = host.ready.localHost?.hostPid
    expect(thirdPid, 'generation 3 reused the Host PID').not.toBe(secondPid)
    const thirdRows = await liveWebRows(scene, host, declared)
    expect([...thirdRows.values()].every(state => state === 'absent' || state === 'state-4'),
      'the next cold Host mounted Web rows despite the Off preference').toBe(true)
    expect((await scene.webServingFacts(host)).indexStatus, 'the next cold Host served the SPA despite Off').not.toBe(200)
    client = await scene.startClient({ label: 'pref-c', ...clientDirectories(scene, 'pref-c') })
    await openWebPage(client, 'C')
    expect(await readAutoStart(client, 'C'), 'the next cold Host did not retain the Off preference').toBe('Off')
    expect(userPreference(scene), 'the Off preference was not persisted at the end').toBe(false)
    // No real journey above created a Session or a Host session log.
    expect(await scene.sessionIds()).toEqual(idsBefore)
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    await closeClient(client, 'C')
    client = undefined
    await scene.stopHost(host)
    host = undefined
  } finally {
    if (client !== undefined && !client.closed) await closeClient(client, 'cleanup').catch(() => undefined)
    if (host !== undefined && !host.exited) await scene.stopHost(host).catch(() => undefined)
    await scene.dispose()
  }
})
