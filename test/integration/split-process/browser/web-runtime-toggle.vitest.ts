/**
 * The live Web toggle is one runtime authority. One held TUI Turn crosses a
 * real OFF and ON: the fresh serving policy is OFF while the TUI Turn and the
 * durable Session stay intact, the already-issued Browser auth keeps working
 * for a real non-Web Host route, the profile has no runtime write, and the
 * re-enabled official surface can observe the Turn's completion.
 *
 * Evidence level: real packed Host + Split TUI + Chromium on ONE Host identity.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  closeWebPage,
  disableWeb,
  enableWeb,
  leaveToComposer,
  openWebPage,
  waitForFrame,
} from '../../../support/split-process-web-ui.ts'

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const root = join(scene.workDir, 'clients', label)
  const cwd = join(root, 'cwd')
  const home = join(root, 'home')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

async function closeClient(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  // Return to the real composer seat and clear any draft before submitting
  // `/exit`; a leftover draft would turn the command into an ordinary prompt.
  await leaveToComposer(client, `${label} exit`)
  await client.press('Ctrl+U')
  try {
    await client.submit('/exit')
  } catch (error) {
    throw new Error(`${label}: /exit could not be submitted: ${error instanceof Error ? error.message : String(error)}`)
  }
  const deadline = Date.now() + 60_000
  let choiceTaken = false
  for (;;) {
    const state = await client.state().catch(() => undefined)
    if (state?.exited === true) break
    if (!choiceTaken) {
      const frame = await client.text().catch(() => '')
      if (frame.includes('Disconnect from dsh-pi-tui') && frame.includes('> Keep working and disconnect')) {
        // The Client's own exit may already own the terminal session here;
        // the Supervisor's close then reads the recorded exit fact.
        await client.press('Enter').catch(() => undefined)
        choiceTaken = true
      }
    }
    if (Date.now() >= deadline) throw new Error(`${label}: the TUI did not exit after /exit`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  let exit
  try {
    exit = await client.close()
  } catch (error) {
    throw new Error(`${label}: normal terminal close failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  expect(exit, `${label} normal exit`).toEqual({ code: 0, signal: null })
}

function readC1Events(root: string): Array<Record<string, any>> {
  const path = join(root, 'events.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

async function waitForC1Event(
  root: string,
  kind: string,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const event = readC1Events(root).find(candidate => candidate.kind === kind)
    if (event !== undefined) return event
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: the Host fixture never recorded ${kind}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

function profileDigest(scene: SplitProcessScene): string {
  const path = join(scene.installation.profileDir, 'cordis.patch.yml')
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'absent'
}

function ownerFingerprint(status: Record<string, any>): string {
  const owners = status.ownerEntries ?? {}
  const entries = status.entries ?? []
  const protectedOwners = ['connection', 'apiRemotes', 'typertGateway', 'sessionController', 'piTuiHostRuntime', 'deepseekAccount']
  return JSON.stringify(protectedOwners.map(owner => [
    owner,
    owners[owner] ?? null,
    entries.filter((entry: Record<string, any>) => entry.name === `@deepseek-ai/dsh-${owner}`).map((entry: Record<string, any>) => entry.fiberUid),
  ]))
}

test('the live web toggle never cancels a held turn and preserves issued browser auth', async () => {
  const scene = await createSplitProcessScene({ browser: true })
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  try {
    host = await scene.startHost({ scenario: 'long-turn', webUi: true })
    expect(host.holdReleasePath, 'the long-turn Host has no hold barrier').toBeTruthy()
    const heldRoot = host.workloadRoot
    expect(heldRoot, 'the long-turn Host has no workload root').toBeTruthy()
    const firstPid = host.ready.localHost?.hostPid
    const firstInstance = host.ready.localHost?.instanceId
    const beforeProfile = profileDigest(scene)
    const beforeOwners = ownerFingerprint(await scene.hostStatus(host))

    // ── The held Turn starts before Web is enabled ────────────────────────
    client = await scene.startClient({ label: 'toggle-tui', ...clientDirectories(scene, 'toggle-tui') })
    const marker = `toggle-held-${Date.now().toString(36)}`
    const step = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
      try {
        return await run()
      } catch (error) {
        throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    await step('open TUI session', () => client!.submit('/new'))
    const surface = await step('wait TUI session', () => client!.waitForSurfaceStatus(
      status => status.sessionOpen === true && typeof status.openSessionId === 'string',
      'TUI Session', 120_000))
    const sessionId = surface.openSessionId as string
    // Type the prompt ONLY once the opened Session's real composer seat is
    // painted; typing into the `/new` transition leaves the draft unsubmitted.
    await waitForFrame(client, frame => frame.includes(sessionId) && /❯/u.test(frame),
      'T3 composer ready', 60_000)
    await step('submit prompt', () => client!.submit(marker))
    const durableUser = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'user/message' && JSON.stringify(event).includes(marker),
      'the TUI durable user message', 120_000)
    expect(durableUser, 'the TUI prompt was not durable').toBeDefined()
    await waitForC1Event(heldRoot!, 'long-turn-held', 'the held Turn marker')

    // ── Enable and load the Browser on the SAME live Turn ─────────────────
    await enableWeb(client, 'T3 enable')
    await closeWebPage(client, 'T3 enable')
    const login = await scene.webAction(host, { kind: 'login' })
    expect(login.shellReady, 'the Browser shell never became ready').toBe(true)
    await scene.webAction(host, { kind: 'open-session', sessionId })
    const opened = await scene.webAction(host,
      { kind: 'conversation', marker, required: [marker], minCount: 1 })
    expect(opened.found, 'the Browser did not paint the held TUI Turn').toBe(true)
    const authBefore = await scene.webAction(host, { kind: 'authenticated-local-host' })
    expect(authBefore.status, 'the issued Browser auth failed on the local-host route before OFF').toBe(200)
    expect(authBefore.instanceId, 'the local-host route returned another Host instance').toBe(firstInstance)

    // ── OFF: fresh serving policy only; the TUI Turn continues ───────────
    await disableWeb(client, 'T3 disable')
    await closeWebPage(client, 'T3 disable')
    expect((await scene.webServingFacts(host)).indexStatus,
      'the fresh serving policy still served the SPA after disable').not.toBe(200)
    const afterDisableStatus = await scene.hostStatus(host)
    expect(afterDisableStatus.localHost?.hostPid, 'the disable replaced the Host PID').toBe(firstPid)
    expect(afterDisableStatus.localHost?.instanceId, 'the disable replaced the Host instance').toBe(firstInstance)
    const afterDisableOwners = ownerFingerprint(afterDisableStatus)
    expect(afterDisableOwners, 'the disable re-mounted a protected Host owner').toBe(beforeOwners)
    expect(profileDigest(scene), 'the runtime toggle wrote the USER profile').toBe(beforeProfile)
    // The held Turn is still held and never terminal.
    const heldEvents = readC1Events(heldRoot!)
    expect(heldEvents.some(event => event.kind === 'long-turn-released'),
      'the held Turn was released during the Web disable').toBe(false)
    const during = scene.sessionEvents(sessionId) ?? []
    expect(during.some(event => event.type === 'turn/end'),
      'the Web disable cancelled or terminated the TUI Turn').toBe(false)
    expect(during.some(event => event.type === 'user/message' && JSON.stringify(event).includes(marker)),
      'the durable user message disappeared').toBe(true)
    // An already-issued Browser connection cookie still reaches a real
    // authenticated non-Web Host route while the SPA is off.
    const authAfter = await scene.webAction(host, { kind: 'authenticated-local-host' })
    expect(authAfter.status, 'the issued Browser auth stopped working after disable').toBe(200)
    expect(authAfter.instanceId, 'the same issued auth reached another Host instance').toBe(firstInstance)
    expect(authAfter.origin, 'the same issued auth reached another Host origin').toBe(authBefore.origin)
    expect(scene.sessionEvents(sessionId)?.some(event => event.type === 'turn/end'),
      'the non-Web route use settled the held Turn').not.toBe(true)

    // ── ON again: the official surface recovers and observes completion ──
    await enableWeb(client, 'T3 re-enable')
    await closeWebPage(client, 'T3 re-enable')
    const serving = await scene.webServingFacts(host)
    expect(serving.indexStatus, 'the re-enabled Host did not serve the SPA').toBe(200)
    expect(serving.graphEntries, 'the re-enabled Host served no graph').toBeGreaterThan(0)
    // The Browser page either reconnected or is recovered through a real page
    // reload of the SAME context; both are official client paths.
    let recovered = false
    try {
      const workspaces = await scene.webAction(host, { kind: 'workspaces' })
      recovered = Array.isArray(workspaces.workspaces)
    } catch {
      const reload = await scene.webAction(host, { kind: 'reload' })
      expect(reload.shellReady, 'the official page reload did not recover the Browser').toBe(true)
      recovered = true
    }
    expect(recovered, 'the Browser surface never recovered after re-enable').toBe(true)
    await scene.webAction(host, { kind: 'open-session', sessionId })
    writeFileSync(host.holdReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
    await waitForC1Event(heldRoot!, 'long-turn-released', 'the released Turn marker')
    const answer = await scene.webAction(host,
      { kind: 'conversation', marker, required: ['long-turn answer'], minCount: 1 })
    expect(answer.found, 'the recovered Browser never painted the Turn answer').toBe(true)
    const terminal = await scene.waitForSessionEvent(sessionId, Number(durableUser.seq),
      event => event.type === 'turn/end', 'the released Turn terminal', 120_000)
    expect(Number(terminal.seq), 'the released Turn did not terminate').toBeGreaterThan(Number(durableUser.seq))
    const tuiText = await client.text()
    expect(tuiText.includes(marker) || tuiText.includes('long-turn answer'),
      'the TUI lost its Turn after the toggle').toBe(true)

    // ── Final OFF leaves an ordinary Host and a terminal Browser ─────────
    await disableWeb(client, 'T3 final disable')
    await closeWebPage(client, 'T3 final disable')
    expect((await scene.webServingFacts(host)).indexStatus,
      'the final disable still served the SPA').not.toBe(200)
    expect(profileDigest(scene), 'the final toggle wrote the USER profile').toBe(beforeProfile)
    await closeClient(client, 'T3 TUI')
    client = undefined
    await scene.stopHost(host)
    host = undefined
  } finally {
    if (host !== undefined && !host.exited && typeof host.holdReleasePath === 'string'
      && !existsSync(host.holdReleasePath)) {
      try {
        writeFileSync(host.holdReleasePath, 'release\n', { mode: 0o600 })
      } catch {
        // The Host already released or exited; nothing is owed here.
      }
    }
    const ownedClient = client
    if (ownedClient !== undefined && !ownedClient.closed) {
      await closeClient(ownedClient, 'cleanup').catch(async () => { await ownedClient.close().catch(() => undefined) })
    }
    if (host !== undefined && !host.exited) await scene.stopHost(host).catch(() => undefined)
    await scene.dispose()
  }
})
