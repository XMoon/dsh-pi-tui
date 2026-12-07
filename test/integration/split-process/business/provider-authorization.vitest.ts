/**
 * Split-process business proof for provider-native authorization.
 *
 * One real Host and two authenticated Clients exercise the official
 * authorization bridge: same-key exclusion, independent authorization of a
 * different key, a withdrawn prompt inside a continuing run, declared Client
 * business-kill release, and a Cancel request racing a committed official run.
 * Evidence comes from the painted surface, official work events and Host
 * status; no credential store or secret value is read.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const MAIN_KEY = 'llm-pi-ai/f7a-main'
const OTHER_KEY = 'llm-pi-ai/f7a-other'
const MARKERS = [
  'f7a-hold-before-prompt',
  'f7a-release-before-prompt',
  'f7a-withdraw',
  'f7a-hold-after-commit',
  'f7a-release-after-commit',
] as const

const SECRET_ANSWER = 'f7a-secret-value-20261112'
const WINNING_ANSWER = 'f7a-winning-answer'
const LABEL_ANSWER = 'f7a-account-label'
const OTHER_SECRET_ANSWER = 'f7a-other-secret'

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

function markerPath(root: string, name: string): string {
  return join(root, name)
}

function clearMarkers(root: string): void {
  for (const name of MARKERS) rmSync(markerPath(root, name), { force: true })
}

function hold(root: string, name: string): void {
  writeFileSync(markerPath(root, name), 'hold\n', { mode: 0o600, flag: 'wx' })
}

function release(root: string, name: string): void {
  writeFileSync(markerPath(root, `f7a-release-${name}`), 'release\n', { mode: 0o600, flag: 'wx' })
}

/** Failure-path unblock: release any held fixture run, then retire hold files. */
function releaseAllHolds(root: string): void {
  for (const [holdName, releaseName] of [
    ['f7a-hold-before-prompt', 'f7a-release-before-prompt'],
    ['f7a-hold-after-commit', 'f7a-release-after-commit'],
  ] as const) {
    if (!existsSync(markerPath(root, holdName))) continue
    writeFileSync(markerPath(root, releaseName), 'release\n', { mode: 0o600, flag: 'a' })
    rmSync(markerPath(root, holdName), { force: true })
  }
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
      throw new Error(`${label}: no matching official work event; saw ${JSON.stringify(readEvents(root).map(value => value.kind))}`)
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

async function leaveWorkspace(client: SplitProcessClient, label: string): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const before = await client.text()
    if (before.includes('❯') && !before.includes('❯ /') && !before.includes('→ ')) return
    await client.press('Esc')
    await waitForFrame(client, frame => frame !== before || frame.includes('❯'), `${label} Esc ${String(attempt)}`, 2_000)
      .catch(() => {})
  }
  if (!(await client.text()).includes('❯') || (await client.text()).includes('❯ /')) {
    throw new Error(`${label}: the main editor seat never returned`)
  }
}

async function openProvider(client: SplitProcessClient, key: string, label: string): Promise<void> {
  await leaveWorkspace(client, `${label} provider exit`)
  await submitLine(client, '/login', label)
  await waitForFrame(client, frame => frame.includes('Models & Credentials'), `${label} Models list`, 30_000)
  await client.press('r')
  await leaveWorkspace(client, `${label} refreshed roster`)
  await submitLine(client, `/login ${key.slice(key.indexOf('/') + 1)}`, label)
  await waitForFrame(client, frame => frame.includes('Sign in (provider)'), `${label} provider detail for ${key}`)
}

function commandDraft(frame: string): string | undefined {
  const lines = frame.split('\n')
  const marker = lines.findLastIndex(line => line.trimStart().startsWith('❯'))
  if (marker < 0) return undefined
  const at = lines[marker]!.indexOf('❯')
  return lines[marker]!.slice(at + '❯'.length).trim()
}

async function submitLine(client: SplitProcessClient, command: string, label: string): Promise<void> {
  await leaveWorkspace(client, `${label} command seat`)
  // The command is the caller-known target; no blind Ctrl+U. The command row
  // itself must carry the exact target before the one Enter; an active
  // completion list is a separate product owner and must not make the row
  // unreadable.
  await client.type(command)
  await waitForFrame(client, frame => commandDraft(frame) === command, `${label} command draft`, 10_000)
  await client.press('Enter')
}

async function answerFreeText(
  client: SplitProcessClient,
  root: string,
  message: string,
  answer: string,
  label: string,
): Promise<void> {
  await waitForFrame(client, frame => frame.includes(message), `${label} prompt painted`)
  await client.type(answer)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Review your answer before submit'), `${label} review page`)
  await client.press('Enter')
  await waitForEvent(root,
    event => event.message === message,
    `${label} official prompt answer`)
}

async function answerSelect(
  client: SplitProcessClient,
  root: string,
  message: string,
  label: string,
): Promise<void> {
  await waitForFrame(client, frame => frame.includes(message), `${label} select prompt painted`)
  await client.press('Down')
  await client.press('Enter')
  await waitForEvent(root, event => event.message === message, `${label} official select answer`)
}

async function waitForAttemptsReleased(scene: SplitProcessScene, host: SplitProcessHostHandle, label: string): Promise<void> {
  const started = Date.now()
  for (;;) {
    const status = await scene.hostStatus(host)
    if (status.authorizationAttempts === 0) return
    if (Date.now() - started >= 120_000) throw new Error(`${label}: the Host still owns an authorization attempt`)
    await sleep(25)
  }
}

async function expectHostAlive(scene: SplitProcessScene, host: SplitProcessHostHandle, label: string): Promise<void> {
  const status = await scene.hostStatus(host)
  expect(status.localHost?.instanceId, `${label}: Host instance changed`).toBe(host.ready.localHost?.instanceId)
  expect(status.localHost?.hostPid, `${label}: Host PID changed`).toBe(host.ready.localHost?.hostPid)
}

async function closeNormally(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  await leaveWorkspace(client, `${label} exit`)
  await client.exitGracefully()
  const exit = await client.close()
  expect(exit, `${label}: normal exit`).toEqual({ code: 0, signal: null })
}

test('one Host isolates competing provider sign-ins and keeps an official commit authoritative over a cancel request', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let root = ''
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'f7a-authorization' })
    const initialStatus = await scene.hostStatus(host)
    const fixtureRow = initialStatus.entries?.find((entry: Record<string, any>) => entry?.id === 'split-process-host-work')
    expect(fixtureRow?.state, `the qualification fixture row state was ${String(fixtureRow?.state)}`).toBe('active')
    expect(initialStatus.services?.piTuiAuthorization, 'the official authorization bridge is not Ready').toBe(true)
    expect(initialStatus.services?.piTuiCredentialRecords, 'the official credential-records bridge is not Ready').toBe(true)
    root = host.workloadRoot ?? ''
    if (root === '') throw new Error('the F7A Host has no workload root')
    clearMarkers(root)
    const before = await waitForEvent(root,
      event => event.kind === 'f7a-flows-registered',
      'official F7A flows registered')
    expect(before.baselineKeys, 'a fixture credential key existed before the case').not.toContain(MAIN_KEY)
    expect(before.baselineKeys, 'a fixture credential key existed before the case').not.toContain(OTHER_KEY)

    const clientA = await scene.startClient({
      label: 'provider-auth-a', ...clientDirectories(scene, 'provider-auth-a'), terminal: 'business-kill',
    })
    const clientB = await scene.startClient({
      label: 'provider-auth-b', ...clientDirectories(scene, 'provider-auth-b'),
    })
    expect(clientA.ready.hostPid).toBe(host.ready.localHost?.hostPid)
    expect(clientB.ready.hostPid).toBe(host.ready.localHost?.hostPid)
    expect(clientB.ready.businessPid).not.toBe(clientA.ready.businessPid)

    // B opens the main provider BEFORE A starts, so its stale roster still
    // advertises that key as available when it tries the same sign-in.
    await openProvider(clientB, MAIN_KEY, 'B main pre-open')
    await openProvider(clientA, MAIN_KEY, 'A main')

    hold(root, 'f7a-hold-before-prompt')
    hold(root, 'f7a-withdraw')
    await clientA.press('Enter')
    await waitForEvent(root, event => event.kind === 'f7a-run-start' && event.key === MAIN_KEY && event.run === 1,
      'first official main run')
    await waitForFrame(clientA, frame => frame.includes('F7A sign-in'), 'A Host notice')
    await waitForFrame(clientA, frame => frame.includes('https://provider.example/f7a'), 'A notice URL')
    await waitForFrame(clientA, frame => frame.includes('F7A-CODE-1'), 'A device code')
    await waitForEvent(root, event => event.kind === 'f7a-before-prompt-held' && event.run === 1,
      'A held before its first prompt')

    await clientB.press('Enter')
    await waitForFrame(clientB, frame => frame.includes('sign-in already in progress'),
      'B same-key official refusal')
    expect(readEvents(root).filter(event => event.kind === 'f7a-run-start' && event.key === MAIN_KEY),
      'the same-key attempt started a second official run').toHaveLength(1)

    // The other key must complete WITHOUT releasing A's held main attempt.
    await openProvider(clientB, OTHER_KEY, 'B other')
    await clientB.press('Enter')
    await waitForFrame(clientB, frame => frame.includes('F7A other sign-in'), 'B other notice')
    await answerFreeText(clientB, root, 'F7A other secret', OTHER_SECRET_ANSWER, 'B other secret')
    await waitForEvent(root, event => event.kind === 'f7a-committed' && event.key === OTHER_KEY,
      'B other official commit')
    await waitForEvent(root, event => event.kind === 'f7a-run-end' && event.key === OTHER_KEY,
      'B other official settlement')
    expect(readEvents(root).some(event => event.kind === 'f7a-before-prompt-released' && event.run === 1),
      'A was released while B authorized another key').toBe(false)

    // A's SAME first run sees its own losing prompt withdrawn, then answers
    // the real secret/text/select prompts and commits through the official seam.
    release(root, 'before-prompt')
    await waitForEvent(root, event => event.kind === 'f7a-withdrawn-prompt' && event.run === 1 && event.outcome === 'withdrawn',
      'A prompt-level withdrawal')
    await waitForFrame(clientA, frame => frame.includes('F7A winning prompt'), 'A winning prompt')
    await answerFreeText(clientA, root, 'F7A winning prompt', WINNING_ANSWER, 'A winning answer')
    await answerFreeText(clientA, root, 'F7A secret code', SECRET_ANSWER, 'A secret answer')
    await answerFreeText(clientA, root, 'F7A account label', LABEL_ANSWER, 'A text answer')
    await answerSelect(clientA, root, 'F7A choose account', 'A select answer')
    await waitForEvent(root, event => event.kind === 'f7a-committed' && event.key === MAIN_KEY && event.run === 1,
      'A exact official main commit')
    await waitForEvent(root, event => event.kind === 'f7a-run-end' && event.key === MAIN_KEY && event.run === 1,
      'A official authorized settlement')
    await waitForAttemptsReleased(scene, host, 'main attempt release after authorized')
    rmSync(markerPath(root, 'f7a-hold-before-prompt'), { force: true })
    rmSync(markerPath(root, 'f7a-release-before-prompt'), { force: true })
    rmSync(markerPath(root, 'f7a-withdraw'), { force: true })

    await waitForFrame(clientA, frame => frame.includes('signed in to F7A main'), 'A authorized outcome')
    await clientA.press('r')
    const current = await waitForFrame(clientA,
      frame => frame.includes('f7a-main') && frame.includes('Credential') && frame.includes('Signed in'),
      'A current credential readback')
    expect(current).toContain('Signed in')
    await expectHostAlive(scene, host, 'after the first main authorization')

    // A new held main attempt is killed at the declared terminal boundary.
    hold(root, 'f7a-hold-before-prompt')
    await openProvider(clientA, MAIN_KEY, 'A held main replay')
    await clientA.press('Enter')
    await waitForEvent(root, event => event.kind === 'f7a-before-prompt-held' && event.run === 2,
      'A second run held before prompt')
    const killed = await clientA.killBusiness()
    expect(killed.signal).toBe('SIGKILL')
    expectNativeKill(await clientA.waitForExit())
    expectNativeKill(await clientA.close())
    await waitForEvent(root, event => event.kind === 'f7a-run-failed' && event.aborted === true,
      'Host withdrawal of the killed Client run')
    await waitForAttemptsReleased(scene, host, 'main attempt release after business kill')
    await expectHostAlive(scene, host, 'after A business kill')
    const hostPid = host.ready.localHost?.hostPid
    await clientB.waitForSurfaceStatus(
      status => status.transport === 'connected'
        && (status.host?.hostPid === hostPid || status.hostPid === hostPid),
      'peer Client remains authenticated and live')
    rmSync(markerPath(root, 'f7a-hold-before-prompt'), { force: true })

    // B starts the exact same key again. The official commit is held and the
    // real Cancel gesture must NOT override its authorized settlement.
    await openProvider(clientB, MAIN_KEY, 'B cancel-race main')
    await clientB.press('Enter')
    await waitForFrame(clientB, frame => frame.includes('F7A secret code'), 'B cancel-race secret prompt')
    await answerFreeText(clientB, root, 'F7A secret code', 'f7a-cancel-race-secret', 'B cancel-race secret')
    await waitForFrame(clientB, frame => frame.includes('F7A account label'), 'B cancel-race text prompt')
    await answerFreeText(clientB, root, 'F7A account label', 'f7a-cancel-race-label', 'B cancel-race text')
    await waitForFrame(clientB, frame => frame.includes('F7A choose account'), 'B cancel-race select prompt')
    hold(root, 'f7a-hold-after-commit')
    await answerSelect(clientB, root, 'F7A choose account', 'B cancel-race select')
    await waitForEvent(root, event => event.kind === 'f7a-committed' && event.key === MAIN_KEY && event.run === 3,
      'B official commit before Cancel')
    await waitForEvent(root, event => event.kind === 'f7a-after-commit-held' && event.run === 3,
      'B official run held after commit')
    await waitForFrame(clientB, frame => frame.includes('Cancel current attempt'), 'B cancel action painted')
    await clientB.press('End')
    await clientB.press('Up')
    await waitForFrame(clientB, frame => frame.includes('> Cancel current attempt'), 'B current cancel action selected')
    await clientB.press('Enter')
    await waitForFrame(clientB, frame => frame.includes('cancellation requested'), 'B cancellation requested')
    release(root, 'after-commit')
    await waitForEvent(root, event => event.kind === 'f7a-run-end' && event.key === MAIN_KEY && event.run === 3,
      'B official settlement after Cancel')
    await waitForFrame(clientB, frame => frame.includes('signed in to F7A main'), 'B official authorized after Cancel')
    expect(readEvents(root).some(event => event.kind === 'f7a-run-failed' && event.run === 3),
      'the official committed run failed after Cancel').toBe(false)
    await waitForAttemptsReleased(scene, host, 'final attempt release')
    await expectHostAlive(scene, host, 'after the Cancel race')

    await closeNormally(clientB, 'provider authorization B')
    await scene.stopHost(host)
    host = undefined
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (root !== '') {
      releaseAllHolds(root)
      rmSync(markerPath(root, 'f7a-withdraw'), { force: true })
      // A released fixture may still be polling its release file: leave the
      // two release markers in place until this Scene's disposal completes.
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, asError(cleanupError)],
          'the provider authorization test failed and its Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
})

function expectNativeKill(exit: { code: number | null; signal: string | null }): void {
  expect(exit.code === null && exit.signal === 'SIGKILL' || exit.code === 137 && exit.signal === null,
    `unexpected declared business-kill terminal ${JSON.stringify(exit)}`).toBe(true)
}
