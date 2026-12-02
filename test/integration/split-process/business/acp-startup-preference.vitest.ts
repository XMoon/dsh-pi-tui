/**
 * Split-process business anchor: the persisted ACP next-start preference.
 *
 * The REAL `/acp` page writes `pi-tui-acp-preferences.autoStart` through the
 * official revision-checked settings writer. The runtime host stays disabled
 * and the SAME Host remains alive; the NEXT cold Host applies the preference
 * independently. A second independent Scene proves the default is Off.
 */

import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type QualificationClientHandle,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { makeProjectRoot } from '../../../support/split-process-skills-ui.ts'
import { AcpRawPeer } from '../../../support/split-acp-client.ts'

function endpointPath(scene: SplitProcessScene): string {
  return process.platform === 'darwin'
    ? join('/private/tmp', `dpt-${String(process.getuid?.())}-${scene.scope.scopeId.slice(0, 40)}`, 'acp.sock')
    : join(scene.scopeDir, 'acp.sock')
}

async function waitForPresent(path: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (existsSync(path)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: path never appeared: ${path}`)
    await sleep(50)
  }
}

async function waitForFrame(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text().catch(() => '')
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the current frame never matched; frame=${JSON.stringify(frame.slice(-2500))}`)
    }
    await sleep(50)
  }
}

async function selectRow(client: SplitProcessClient, text: string): Promise<string> {
  for (let step = 0; step < 10; step += 1) {
    const frame = await client.text()
    const focused = frame.split('\n').find(line => line.includes(text) && /(?:^|\s)>/u.test(line))
    if (focused !== undefined) return frame
    const before = frame
    await client.press('Down')
    await waitForFrame(client, next => next !== before, `${text} focus step ${String(step + 1)}`)
  }
  throw new Error(`the page never focused the ${JSON.stringify(text)} row`)
}

async function writePreferenceFromPage(
  client: SplitProcessClient,
  scene: SplitProcessScene,
  peer: QualificationClientHandle,
  target: 'On' | 'Off',
  label: string,
): Promise<void> {
  await selectRow(client, 'Start automatically')
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Choose the value the next Host start applies:'), `${label}: choice opens`)
  await selectRow(client, target)
  await client.press('Enter')
  await waitForFrame(client, frame => /Confirm save \[Enter\]/u.test(frame), `${label}: Confirm save is painted`)
  await client.press('Enter')
  await waitForFrame(client, frame => /Refresh \[R\]/u.test(frame), `${label}: the page settles after save`)
  const read = await scene.acpAutoStart(peer)
  expect(read.ok, `${label}: preference readback succeeds`).toBe(true)
  expect(read.autoStart, `${label}: preference readback is ${target}`).toBe(target === 'On')
  expect(read.userOverridden, `${label}: the page wrote a USER override`).toBe(true)
}

async function leaveSettings(client: SplitProcessClient): Promise<void> {
  for (let step = 0; step < 5; step += 1) {
    const frame = await client.text()
    if (!frame.includes('Settings ·')) break
    const before = frame
    await client.press('Escape')
    await waitForFrame(client, next => next !== before, `Settings Esc step ${String(step + 1)}`)
  }
  expect((await client.text()).includes('Settings ·'), 'the Settings workspace closes with the real Esc ladder').toBe(false)
}

test('the page writes the next-start preference without touching the live listener and the next cold Host applies it', async () => {
  const sceneA = await createSplitProcessScene()
  let sceneB: SplitProcessScene | undefined
  let client: SplitProcessClient | undefined
  let peer: QualificationClientHandle | undefined
  let primary: unknown
  try {
    const hostA = await sceneA.startHost()
    const root = join(sceneA.workDir, 'startup-preference')
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const cwd = makeProjectRoot(join(root, 'cwd'))
    client = await sceneA.startClient({ label: 'acp-preference-tui', cwd, home, cols: 120, rows: 40 })
    peer = (await sceneA.startQualificationClients({ mode: 'peer-acp' }))[0]!
    const endpointA = endpointPath(sceneA)
    const hostBefore = await sceneA.hostStatus(hostA)
    expect(await sceneA.acpAutoStart(peer), 'the default preference starts Off').toMatchObject({
      ok: true,
      autoStart: false,
      userOverridden: false,
    })

    await client.submit('/acp')
    await waitForFrame(client, frame => frame.includes('Settings · Host · ACP access'), 'the /acp page mounts')
    await waitForFrame(client, frame => /Listener\s+Disabled/u.test(frame), 'the runtime listener is disabled')

    // Write On through the real page, then Off, then On again. Every save keeps
    // the SAME Host and dispatches zero runtime writes.
    await writePreferenceFromPage(client, sceneA, peer, 'On', 'page On')
    expect(existsSync(endpointA), 'saving On does not bind the live listener').toBe(false)
    expect(await sceneA.acpAccess(peer), 'saving On leaves the runtime disabled').toMatchObject({ status: 'disabled' })
    await writePreferenceFromPage(client, sceneA, peer, 'Off', 'page Off')
    expect(existsSync(endpointA), 'saving Off does not bind the live listener').toBe(false)
    await writePreferenceFromPage(client, sceneA, peer, 'On', 'page On again')
    expect(existsSync(endpointA), 'the second On save does not bind the live listener').toBe(false)
    const hostAfter = await sceneA.hostStatus(hostA)
    expect(hostAfter.localHost?.hostPid, 'the preference saves keep the same Host PID').toBe(hostBefore.localHost?.hostPid)
    expect(hostAfter.localHost?.instanceId).toBe(hostBefore.localHost?.instanceId)

    await leaveSettings(client)
    await client.exitGracefully()
    client = undefined
    await sceneA.finishEntry(peer)
    peer = undefined
    await sceneA.stopHost(hostA)

    // Cold A applies On: the listener binds before Ready and serves.
    const coldA: SplitProcessHostHandle = await sceneA.startHost()
    await waitForPresent(endpointA, 'the cold On preference binds the endpoint')
    const coldPeer = new AcpRawPeer(await sceneA.openAcpRaw(coldA))
    expect((await coldPeer.initialize()).result?.protocolVersion, 'the cold On endpoint serves ACP v1').toBe(1)
    await coldPeer.close()
    await sceneA.stopHost(coldA)

    // A second independent Scene keeps the default Off: its cold Host binds
    // nothing and its own preference is unaffected by Scene A.
    sceneB = await createSplitProcessScene()
    const endpointB = endpointPath(sceneB)
    await sceneB.startHost()
    expect(existsSync(endpointB), 'the independent default-Off Scene binds nothing').toBe(false)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (peer !== undefined) {
      try { await sceneA.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    if (client !== undefined) {
      try { await client.exitGracefully() } catch { /* the Scene backstop owns the refuse path */ }
    }
    const results = await Promise.allSettled([
      sceneA.dispose(),
      ...(sceneB === undefined ? [] : [sceneB.dispose()]),
    ])
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError([...(primary === undefined ? [] : [primary]), ...failures.map(failure => failure.reason)],
        'ACP startup preference: test failure and Scene cleanup failure')
    }
  }
})
