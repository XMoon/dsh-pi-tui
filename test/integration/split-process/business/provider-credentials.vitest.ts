/**
 * Split-process business proof for stored credential records.
 *
 * Two authenticated Clients read and clear exact records through the real
 * Host/TUI composition. Official record-updated events and fresh surfaces
 * prove cross-Client currentness; the DeepSeek Account route is kept separate
 * from the generic record list. No credential store or secret value is read.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

type WorkEvent = Record<string, any>

const GRANT_KEY = 'llm-pi-ai/f7b-grant'
const API_KEY_KEY = 'llm-pi-ai/f7b-api-key'
const ORPHAN_KEY = 'other-plugin/f7b-orphan'
const SEEDED_SECRET_VALUES = [
  'f7b-grant-token-sentinel-20261112',
  'f7b-api-key-value-sentinel-20261112',
  'f7b-env-value-sentinel-20261112',
  'f7b-orphan-token-sentinel-20261112',
  'f7b-account-token-sentinel-20261112',
]
const ACCOUNT_KEY = 'deepseek-account-platform/default'

const SETTINGS_CATEGORIES = [
  'About', 'Host', 'Models', 'Account', 'Agent', 'Appearance',
  'Conversation', 'Input & Terminal', 'Tools', 'Plugins',
]

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const root = join(scene.workDir, 'clients', label)
  const cwd = join(root, 'cwd')
  const home = join(root, 'home')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

function readEvents(root: string): WorkEvent[] {
  const path = join(root, 'events.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(line => line !== '').map(line => JSON.parse(line) as WorkEvent)
}

async function waitForEvent(
  root: string,
  predicate: (event: WorkEvent) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<WorkEvent> {
  const started = Date.now()
  for (;;) {
    const event = readEvents(root).find(predicate)
    if (event !== undefined) return event
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching official record event; saw ${JSON.stringify(readEvents(root).map(value => value.kind))}`)
    }
    await sleep(25)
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
    const frame = await client.text()
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the expected surface state was not painted`)
    }
    await sleep(25)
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
    if (!(await client.text()).includes(text)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: ${JSON.stringify(text)} remained painted`)
    await sleep(25)
  }
}

async function submitCommand(client: SplitProcessClient, command: string, label: string): Promise<void> {
  const query = command.startsWith('/') ? command.slice(1) : command
  await client.press('/')
  await waitForFrame(client, frame => frame.includes('❯ /'), `${label} slash command menu`, 10_000)
  await client.type(query)
  await waitForFrame(client, frame => frame.includes(`❯ /${query}`), `${label} command filter`, 10_000)
  await client.press('Enter')
}

async function leaveWorkspace(client: SplitProcessClient, label: string): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const before = await client.text()
    if (before.includes('❯') && !before.includes('❯ /') && !before.includes('→ ')) return
    await client.press('Esc')
    await waitForFrame(client, frame => frame !== before || frame.includes('❯'), `${label} Esc ${String(attempt)}`, 2_000)
      .catch(() => {})
  }
  const finalFrame = await client.text()
  if (!finalFrame.includes('❯') || finalFrame.includes('❯ /')) {
    throw new Error(`${label}: the main editor seat never returned`)
  }
}

async function openStoredCredentials(client: SplitProcessClient, label: string): Promise<void> {
  await leaveWorkspace(client, `${label} records exit`)
  await submitCommand(client, '/logout', `${label} /logout`)
  await waitForFrame(client, frame => frame.includes('Stored credentials'), `${label} stored credentials list`)
}

function rowSelected(frame: string, key: string): boolean {
  return frame.split('\n').some(line => {
    const at = line.indexOf(key)
    return at >= 22 && line.lastIndexOf('> ', at) >= 22
  })
}

async function focusPageFromRail(client: SplitProcessClient, label: string): Promise<void> {
  const frame = await client.text()
  if (frame.split('\n').at(-1)?.includes('Up/Down select') === true) return
  const railFocused = frame.split('\n').some(line =>
    /^\s*(?:>\s)(?:About|Host|Models|Account|Agent|Appearance|Conversation|Input & Terminal|Tools|Plugins)\b/u.test(line))
  if (railFocused) {
    await client.press('Right')
    await waitForFrame(client, current => current.includes('Up/Down select'), `${label} list focus`, 10_000)
  }
}

async function selectStoredRow(client: SplitProcessClient, key: string, label: string): Promise<void> {
  await focusPageFromRail(client, label)
  const first = await client.text()
  await client.press('Home')
  await sleep(25)
  for (let step = 0; step < SETTINGS_CATEGORIES.length + 4; step += 1) {
    const frame = await client.text()
    if (rowSelected(frame, key)) return
    await client.press('Down')
    const before = frame
    await waitForFrame(client, current => rowSelected(current, key) || current !== before,
      `${label} Down ${String(step)}`, 10_000)
  }
  throw new Error(`${label}: the exact record row was never selected`)
}

async function clearSelectedRecord(
  client: SplitProcessClient,
  root: string,
  key: string,
  label: string,
): Promise<void> {
  await selectStoredRow(client, key, label)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Clear stored credential'), `${label} confirmation`)
  await waitForFrame(client, frame => frame.includes('This clears the local stored credential'), `${label} armed confirmation`)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('local stored credential cleared'), `${label} clear outcome`)
  await waitForEvent(root, event => event.kind === 'f7b-record-updated' && event.key === key,
    `${label} official record-updated event`)
}

async function closeNormally(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  await leaveWorkspace(client, `${label} exit`)
  await client.exitGracefully()
  const exit = await client.close()
  expect(exit, `${label}: normal exit`).toEqual({ code: 0, signal: null })
}

async function expectHostAlive(scene: SplitProcessScene, host: SplitProcessHostHandle, label: string): Promise<void> {
  const status = await scene.hostStatus(host)
  expect(status.localHost?.instanceId, `${label}: Host instance changed`).toBe(host.ready.localHost?.instanceId)
  expect(status.localHost?.hostPid, `${label}: Host PID changed`).toBe(host.ready.localHost?.hostPid)
}

test('clearing exact stored records updates a second Client while the Account route keeps its stored identity and balance', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let clientA: SplitProcessClient | undefined
  let clientB: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'f7b-credential-records' })
    const root = host.workloadRoot
    if (root === null || root === undefined) throw new Error('the F7B Host has no workload root')
    const initialStatus = await scene.hostStatus(host)
    const fixtureRow = initialStatus.entries?.find((entry: Record<string, any>) => entry?.id === 'split-process-host-work')
    expect(fixtureRow?.state, `the qualification fixture row state was ${String(fixtureRow?.state)} among ${JSON.stringify((initialStatus.entries ?? []).map((entry: Record<string, any>) => entry?.id))}`).toBe('active')
    expect(initialStatus.services?.piTuiAuthorization, 'the F7A authorization service is not Ready').toBe(true)
    expect(initialStatus.services?.piTuiCredentialRecords, 'the credential-records service is not Ready').toBe(true)
    const seeded = await waitForEvent(root, event => event.kind === 'f7b-records-seeded', 'official credential seeds')
    for (const key of [GRANT_KEY, API_KEY_KEY, ORPHAN_KEY, ACCOUNT_KEY]) {
      expect(seeded.keys, `${key} was not seeded by the official store`).toContain(key)
    }
    expect(seeded.baselineKeys, 'a fixture record key existed before the case').not.toContain(GRANT_KEY)
    expect(seeded.baselineKeys, 'a fixture record key existed before the case').not.toContain(API_KEY_KEY)
    expect(seeded.baselineKeys, 'a fixture record key existed before the case').not.toContain(ORPHAN_KEY)
    const status = await scene.hostStatus(host)
    expect(status.services?.piTuiAuthorization, 'the F7A authorization service is not Ready').toBe(true)
    expect(status.services?.piTuiCredentialRecords, 'the credential-records service is not Ready').toBe(true)

    clientA = await scene.startClient({
      label: 'provider-records-a', ...clientDirectories(scene, 'provider-records-a'),
    })
    clientB = await scene.startClient({
      label: 'provider-records-b', ...clientDirectories(scene, 'provider-records-b'),
    })
    expect(clientA.ready.hostPid).toBe(host.ready.localHost?.hostPid)
    expect(clientB.ready.hostPid).toBe(host.ready.localHost?.hostPid)
    expect(clientB.ready.businessPid).not.toBe(clientA.ready.businessPid)

    await openStoredCredentials(clientA, 'A initial')
    const aList = await waitForFrame(clientA,
      frame => frame.includes(GRANT_KEY) && frame.includes(API_KEY_KEY) && frame.includes(ORPHAN_KEY),
      'A exact ordinary record rows')
    expect(aList).toContain('stored record (api-key)')
    expect(aList).toContain('stored record (grant)')
    expect(aList).not.toContain(ACCOUNT_KEY)

    await openStoredCredentials(clientB, 'B initial')
    const bList = await waitForFrame(clientB, frame => frame.includes(GRANT_KEY), 'B pre-delete record rows')
    expect(bList).toContain(API_KEY_KEY)
    expect(bList).not.toContain(ACCOUNT_KEY)

    await clearSelectedRecord(clientA, root, GRANT_KEY, 'A grant clear')
    await leaveWorkspace(clientA, 'A after clear')
    await openStoredCredentials(clientA, 'A current readback')
    await waitForFrame(clientA, frame => frame.includes(API_KEY_KEY) && frame.includes(ORPHAN_KEY),
      'A preserved records after grant clear')
    await waitForFrameGone(clientA, GRANT_KEY, 'A deleted grant absent from current list')

    await clientB.type('r')
    await waitForFrameGone(clientB, GRANT_KEY, 'B sees the grant removed from its own refresh')
    const bAfterRefresh = await waitForFrame(clientB,
      frame => frame.includes(API_KEY_KEY) && frame.includes(ORPHAN_KEY),
      'B preserved exact rows after refresh')
    expect(bAfterRefresh).toContain('stored record (api-key)')
    expect(bAfterRefresh).toContain('stored record (grant)')

    await clearSelectedRecord(clientB, root, ORPHAN_KEY, 'B foreign orphan clear')
    await leaveWorkspace(clientB, 'B after orphan clear')
    await openStoredCredentials(clientB, 'B current readback')
    await waitForFrame(clientB, frame => frame.includes(API_KEY_KEY), 'B retained API key after orphan clear')
    await waitForFrameGone(clientB, ORPHAN_KEY, 'B deleted orphan absent from current list')

    expect(await scene.accountObservation(host)).toMatchObject({ profileCount: expect.any(Number), failureCount: 0 })
    await leaveWorkspace(clientA, 'A Account route exit')
    await submitCommand(clientA, '/logout deepseek-account', 'A Account deep link')
    await waitForFrame(clientA,
      frame => frame.includes('DeepSeek Account')
        && frame.includes('Signed in (stored credential)')
        && frame.includes('M6 Account'),
      'A stored Account surface')
    if ((await clientA.text()).includes('Sign out confirmation')) await clientA.press('Escape')
    const accountFrame = await waitForFrame(clientA,
      frame => frame.includes('Signed in (stored credential)')
        && frame.includes('M6 Account')
        && !frame.includes('Sign out confirmation'),
      'A current stored Account surface')
    expect(accountFrame).toContain('M6 Account')
    expect(accountFrame).toContain('Recharge: 12.50 CNY')
    expect(accountFrame).toContain('Bonus: 3.0000 CNY')
    expect(accountFrame).not.toContain('Clear stored credential')
    expect(accountFrame).not.toContain('Sign out confirmation')

    await leaveWorkspace(clientA, 'A Account exit')
    await submitCommand(clientA, '/login', 'A /login after record work')
    await waitForFrame(clientA, frame => frame.includes('Models & Credentials'), 'A Models reachable after Account')

    await leaveWorkspace(clientA, 'A API reference exit')
    await openStoredCredentials(clientA, 'A final stored list')
    const finalList = await waitForFrame(clientA, frame => frame.includes(API_KEY_KEY), 'A retained API reference')
    expect(finalList).toContain('stored record (api-key)')
    expect(finalList).not.toContain(GRANT_KEY)
    expect(finalList).not.toContain(ORPHAN_KEY)
    expect(finalList).not.toContain(ACCOUNT_KEY)
    const capturedCredentialSurfaces = [aList, bList, bAfterRefresh, accountFrame, finalList]
    for (const value of SEEDED_SECRET_VALUES) {
      expect(capturedCredentialSurfaces.some(frame => frame.includes(value)),
        'a credential secret value appeared in a captured safe UI surface').toBe(false)
    }

    await leaveWorkspace(clientA, 'A final Account exit')
    await submitCommand(clientA, '/logout deepseek-account', 'A final Account deep link')
    await waitForFrame(clientA,
      frame => frame.includes('Signed in (stored credential)') && frame.includes('M6 Account'),
      'A Account grant still current')
    await expectHostAlive(scene, host, 'after stored record work')

    await closeNormally(clientB, 'provider records B')
    await closeNormally(clientA, 'provider records A')
    await scene.stopHost(host)
    host = undefined
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, asError(cleanupError)],
          'the credential records test failed and its Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
})
