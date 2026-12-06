/**
 * Split-process business anchor: sessionless model default persistence,
 * two-Client Host receive-order serialization, post-dispatch ACK-loss
 * reconciliation, and cold-Host first-request fallback.
 *
 * Evidence is the real packed `/model` surface, official Host Config save and
 * `session.modelCatalog()` readback, the qualified post-dispatch ACK-loss
 * transport hook, and the first actual durable `request/header` on a cold Host
 * over the SAME isolated Profile.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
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

const PROVIDER = 'c1-qualification'
const BASE_MODEL = 'c1'
const TARGET_MODEL = 'c1-pro'
const FIRST_REQUEST_MARKER = 'model-default-first-request'

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const cwd = join(scene.workDir, 'model-defaults-workspace')
  const home = join(scene.workDir, `${label}-home`)
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

function profileUserDefaultModel(profileDir: string): { provider?: string; model?: string } | undefined {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) return undefined
  const rows = parseYaml(readFileSync(patchPath, 'utf8'))
  if (!Array.isArray(rows)) return undefined
  const entry = rows.filter(row => row?.id === 'agent-default-model' && row.config !== undefined).at(-1)
  return entry?.config as { provider?: string; model?: string } | undefined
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
      throw new Error(`${label}: timed out waiting for frame; tail=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

/** Locate the exact route row for `modelId` inside the provider group (never the search box). */
function routeRow(frame: string, modelId: string): string | undefined {
  const escaped = modelId.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const routePattern = new RegExp(`(?:^|[│\\s>])(?:${PROVIDER}/)?${escaped}(?![A-Za-z0-9_/-])`, 'u')
  const lines = frame.split('\n')
  const groupHeader = lines.findIndex(line => line.includes(`${PROVIDER} ·`))
  const listLines = groupHeader >= 0 ? lines.slice(groupHeader + 1) : lines
  return listLines.find(line => routePattern.test(line))
}

async function closeModelPanel(client: SplitProcessClient, label: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (!(await client.text()).includes('Models')) return
    await client.press('Escape')
    const closed = await waitForFrame(client, frame => !frame.includes('Models'), `${label} Esc`, 2_000)
      .then(() => true)
      .catch(() => false)
    if (closed) return
  }
  if ((await client.text()).includes('Models')) {
    throw new Error(`${label}: the /model panel survived the Esc ladder`)
  }
}

function footerText(frame: string): string {
  return frame.split('\n').filter(line => line.trim() !== '').slice(-3).join('\n')
}

function userMessageText(event: { type?: string; data?: Record<string, any> }): string | undefined {
  if (event.type !== 'user/message') return undefined
  const data = event.data
  if (data?.source?.kind !== 'user' || !Array.isArray(data.content)) return undefined
  return data.content
    .filter((part: Record<string, any>) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: Record<string, any>) => String(part.text))
    .join('\n')
}

async function openModelPanel(client: SplitProcessClient, label: string): Promise<string> {
  await closeModelPanel(client, `${label} previous panel`)
  await waitForFrame(client, frame => frame.includes('❯'), `${label} composer seat`, 60_000)
  let echoed = false
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await client.press('Ctrl+U')
    await client.type('/model')
    echoed = await waitForFrame(client, frame => frame.includes('❯ /model'), `${label} /model echoed`, 2_000)
      .then(() => true)
      .catch(() => false)
    if (echoed) break
  }
  if (!echoed) {
    throw new Error(`${label}: composer never echoed /model`)
  }
  await client.press('Enter')
  return await waitForFrame(
    client,
    frame => frame.includes('Models') && !frame.includes('Loading models'),
    `${label} hydrated model directory`,
  )
}

async function filterModel(client: SplitProcessClient, modelId: string, label: string): Promise<string> {
  await client.type(modelId)
  return await waitForFrame(
    client,
    frame => routeRow(frame, modelId) !== undefined,
    `${label} filtered ${modelId}`,
    60_000,
  )
}

async function saveDefaultModel(client: SplitProcessClient, modelId: string, label: string): Promise<void> {
  await openModelPanel(client, label)
  await filterModel(client, modelId, label)
  await client.press('Enter')
  const afterClose = await waitForFrame(
    client,
    frame => !frame.includes('Models'),
    `${label} picker closed after save`,
  )
  const flat = afterClose.replace(/\s+/gu, ' ')
  const failure = flat.match(/model default save:[^\n]*/u)
  if (failure !== null) {
    throw new Error(`${label}: unexpected save failure notice: ${failure[0]}`)
  }
}

async function assertHostDefaultRoute(client: SplitProcessClient, expectedModel: string, otherModel: string, label: string): Promise<string> {
  await openModelPanel(client, `${label} open`)
  await filterModel(client, expectedModel, `${label} filter ${expectedModel}`)
  const expectedFrame = await waitForFrame(
    client,
    frame => {
      const row = routeRow(frame, expectedModel)
      return row !== undefined && row.includes('[default]')
    },
    `${label} exact [default] bound to ${expectedModel}`,
    60_000,
  )
  const expectedRow = routeRow(expectedFrame, expectedModel)
  expect(expectedRow).toBeDefined()
  expect(expectedRow).toContain('[default]')
  expect(expectedRow).not.toContain('[current]')
  await closeModelPanel(client, `${label} close expected`)

  await openModelPanel(client, `${label} verify other`)
  const otherFrame = await filterModel(client, otherModel, `${label} filter ${otherModel}`)
  const otherRow = routeRow(otherFrame, otherModel)
  expect(otherRow).toBeDefined()
  expect(otherRow).not.toContain('[default]')
  await closeModelPanel(client, `${label} close other`)
  return expectedFrame
}

async function exitClientNormally(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  await closeModelPanel(client, `${label} before exit`)
  await waitForFrame(client, frame => frame.includes('❯'), `${label} composer seat before exit`, 60_000)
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

test('persists sessionless model defaults in Host receive order and reconciles a lost save acknowledgement', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  const uiClients: SplitProcessClient[] = []
  try {
    const idsBefore = new Set(await scene.sessionIds())
    const logCountBefore = scene.hostSessionLogCount()

    // ── 1. Host #1 (model-defaults) + baseline c1 route verification ────────
    const host1 = await scene.startHost({ scenario: 'model-defaults' })
    const host1Facts = (await scene.hostStatus(host1)).localHost
    expect(host1.ready.localHost?.hostPid).toBeGreaterThan(0)

    const clientA = await scene.startClient({
      label: 'model-defaults-a',
      ...clientDirectories(scene, 'model-defaults-a'),
    })
    uiClients.push(clientA)
    expect(clientA.ready.transport).toBe('connected')
    expect(clientA.ready.surfaceMounted).toBe(true)
    expect(clientA.ready.sessionOpen).toBe(false)
    expect(clientA.ready.hostPid).toBe(host1.ready.localHost?.hostPid)

    // Verify both offline routes exist in the live Host directory; establish c1
    // baseline through the real save owner only if the fresh profile did not
    // already default to c1.
    const initialDir = await openModelPanel(clientA, 'model-defaults baseline')
    const hasBase = routeRow(initialDir, BASE_MODEL) !== undefined
    const hasTarget = routeRow(initialDir, TARGET_MODEL) !== undefined
    if (!hasBase || !hasTarget) {
      throw new Error(`model-defaults STOP: expected both ${PROVIDER}/${BASE_MODEL} and ${PROVIDER}/${TARGET_MODEL} in directory`)
    }
    const baseInitiallyDefault = routeRow(initialDir, BASE_MODEL)?.includes('[default]') === true
    const targetInitiallyDefault = routeRow(initialDir, TARGET_MODEL)?.includes('[default]') === true
    await closeModelPanel(clientA, 'model-defaults baseline close')
    if (!baseInitiallyDefault || targetInitiallyDefault) {
      await saveDefaultModel(clientA, BASE_MODEL, 'model-defaults baseline setup')
    }
    await assertHostDefaultRoute(clientA, BASE_MODEL, TARGET_MODEL, 'model-defaults baseline readback')
    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)

    // ── 2. Client A saves c1-pro; Host authority + USER row + zero Sessions ─
    await saveDefaultModel(clientA, TARGET_MODEL, 'model-defaults A save c1-pro')
    await assertHostDefaultRoute(clientA, TARGET_MODEL, BASE_MODEL, 'model-defaults A reread c1-pro')
    expect(profileUserDefaultModel(scene.installation.profileDir)).toEqual({
      provider: PROVIDER,
      model: TARGET_MODEL,
    })
    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    await assertSameHost(scene, host1, host1Facts, 'after A save')

    // ── 4. Second independent Client D with post-dispatch ACK loss ──────────
    // D is a real second writer on the SAME Host (different business PID; the
    // real post-dispatch ACK-loss option is unchanged).
    const clientD = await scene.startClient({
      label: 'model-defaults-d',
      ...clientDirectories(scene, 'model-defaults-d'),
      settingsFault: 'model-default-ack-loss',
    })
    uiClients.push(clientD)
    expect(clientD.ready.sessionOpen).toBe(false)
    expect(clientD.ready.surfaceMounted).toBe(true)
    expect(clientD.ready.businessPid).not.toBe(clientA.ready.businessPid)

    // D first reads A's authoritative TARGET, then dispatches ONE save of the
    // DIFFERENT BASE: the Host processes it and discards the ACK.
    await assertHostDefaultRoute(clientD, TARGET_MODEL, BASE_MODEL, 'model-defaults D fresh read of A TARGET')
    await openModelPanel(clientD, 'model-defaults D ACK-loss')
    await filterModel(clientD, BASE_MODEL, 'model-defaults D filter c1')
    await clientD.press('Enter')
    await waitForFrame(clientD, frame => !frame.includes('Models'), 'model-defaults D panel closed on indeterminate')
    const ackFrame = await waitForFrame(
      clientD,
      frame => {
        const flat = frame.replace(/\s+/gu, ' ')
        return /model default save:/u.test(flat) && /may still land|indeterminate/iu.test(flat)
      },
      'model-defaults D indeterminate ACK-loss notice',
      60_000,
    )
    expect(ackFrame.replace(/\s+/gu, ' ')).toMatch(/model default save:.*(?:may still land|indeterminate)/iu)

    // Reconcile through fresh authoritative reads without any second save.
    await assertHostDefaultRoute(clientD, BASE_MODEL, TARGET_MODEL, 'model-defaults D reconcile read')
    await assertHostDefaultRoute(clientA, BASE_MODEL, TARGET_MODEL, 'model-defaults A cross-check after ACK loss')
    expect(profileUserDefaultModel(scene.installation.profileDir)).toEqual({
      provider: PROVIDER,
      model: BASE_MODEL,
    })
    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    await assertSameHost(scene, host1, host1Facts, 'after D ACK-loss reconcile')

    // D now makes a NEW ordinary confirmed user selection of the TARGET: the
    // one-shot ACK loss is already consumed, so this is not a retry of the lost
    // write. A and D are both real normal writers in the A→D→A receive order.
    await saveDefaultModel(clientD, TARGET_MODEL, 'model-defaults D normal confirmed save c1-pro')
    await assertHostDefaultRoute(clientD, TARGET_MODEL, BASE_MODEL, 'model-defaults D reread TARGET')
    await assertHostDefaultRoute(clientA, TARGET_MODEL, BASE_MODEL, 'model-defaults A reread TARGET')
    expect(profileUserDefaultModel(scene.installation.profileDir)).toEqual({
      provider: PROVIDER,
      model: TARGET_MODEL,
    })
    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    await assertSameHost(scene, host1, host1Facts, 'after D normal confirmed save')

    // Leave the shared profile on the no-effort c1 route. Host #2 will add
    // reasoning metadata to THAT route, so the default write stays absent
    // effort while the display derives low from the real catalog.
    await saveDefaultModel(clientA, BASE_MODEL, 'model-defaults pre-reasoning c1 setup')
    await assertHostDefaultRoute(clientA, BASE_MODEL, TARGET_MODEL, 'model-defaults pre-reasoning c1 readback')
    await assertHostDefaultRoute(clientD, BASE_MODEL, TARGET_MODEL, 'model-defaults D c1 readback before cold restart')
    expect(profileUserDefaultModel(scene.installation.profileDir)).toEqual({
      provider: PROVIDER,
      model: BASE_MODEL,
    })

    await exitClientNormally(clientD, 'model-defaults-d')
    await exitClientNormally(clientA, 'model-defaults-a')
    await scene.stopHost(host1)

    // ── 5. Cold Host #2 + fresh Client C first actual request/header ────────
    const host2 = await scene.startHost({ scenario: 'model-defaults', reasoningEffort: true })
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

    const clientC = await scene.startClient({
      label: 'model-defaults-c',
      ...clientDirectories(scene, 'model-defaults-c'),
    })
    uiClients.push(clientC)
    expect(clientC.ready.sessionOpen).toBe(false)
    expect(clientC.ready.surfaceMounted).toBe(true)
    expect(clientC.ready.hostPid).toBe(host2.ready.localHost?.hostPid)

    await assertHostDefaultRoute(clientC, BASE_MODEL, TARGET_MODEL, 'model-defaults C cold readback')
    expect(profileUserDefaultModel(scene.installation.profileDir)).toEqual({
      provider: PROVIDER,
      model: BASE_MODEL,
    })
    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)

    // Submit one offline prompt from the empty composer without manually picking a model.
    await waitForFrame(clientC, frame => frame.includes('❯'), 'model-defaults C composer ready', 60_000)
    await clientC.press('Ctrl+U')
    await clientC.submit(FIRST_REQUEST_MARKER)
    const opened = await clientC.waitForSurfaceStatus(
      record => record.sessionOpen === true && typeof record.openSessionId === 'string',
      'model-defaults C first Session opened',
    )
    const sessionId = String(opened.openSessionId)
    expect(idsBefore.has(sessionId)).toBe(false)
    await scene.waitForHostSessionHeader(sessionId, 'model-defaults C Session header')
    const addedSessions = (await scene.sessionIds()).filter(id => !idsBefore.has(id))
    expect(addedSessions).toEqual([sessionId])

    const userEvent = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => userMessageText(event)?.trim() === FIRST_REQUEST_MARKER,
      'model-defaults C authored human user/message',
    )
    const userSeq = userEvent.seq
    expect(userSeq, 'authored user/message durable seq').toBeTypeOf('number')

    const eventsAtUser = scene.sessionEvents(sessionId) ?? []
    const turnStart = eventsAtUser
      .filter(event => event.type === 'turn/start'
        && typeof event.data?.turn === 'number'
        && typeof event.seq === 'number'
        && event.seq < userSeq!)
      .at(-1)
    expect(turnStart, 'enclosing open turn/start before authored user/message').toBeDefined()
    const turnNumber = turnStart!.data!.turn as number
    const endedBeforeUser = eventsAtUser.some(
      event => event.type === 'turn/end'
        && event.data?.turn === turnNumber
        && typeof event.seq === 'number'
        && event.seq <= userSeq!,
    )
    expect(endedBeforeUser, `turn ${String(turnNumber)} already ended before user/message`).toBe(false)

    const assistantAnswer = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'assistant/message'
        && event.data?.turn === turnNumber
        && typeof event.seq === 'number'
        && event.seq > userSeq!,
      `model-defaults C assistant/message in turn ${String(turnNumber)}`,
    )
    const assistantSeq = assistantAnswer.seq!

    const turnEnd = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'turn/end'
        && event.data?.turn === turnNumber
        && event.data?.reason?.kind === 'completed'
        && typeof event.seq === 'number'
        && event.seq > assistantSeq,
      `model-defaults C completed turn/end for turn ${String(turnNumber)}`,
    )
    const turnEndSeq = turnEnd.seq!

    const events = scene.sessionEvents(sessionId) ?? []
    const turnInterval = events.filter(
      event => typeof event.seq === 'number' && event.seq > userSeq! && event.seq < turnEndSeq,
    )
    const requestHeader = turnInterval.find(event => event.type === 'request/header')
    expect(requestHeader, `first request/header inside turn ${String(turnNumber)}`).toBeDefined()
    expect(requestHeader?.data?.header?.config?.provider).toBe(PROVIDER)
    expect(requestHeader?.data?.header?.config?.model).toBe(BASE_MODEL)
    expect(assistantSeq).toBeLessThan(turnEndSeq)

    // A real ordinary blank created by official /new (no prompt and no local
    // /model) follows the Host default; a live recorded Session does not.
    const clientE = await scene.startClient({
      label: 'model-defaults-e',
      ...clientDirectories(scene, 'model-defaults-e'),
    })
    uiClients.push(clientE)
    await waitForFrame(clientE, frame => frame.includes('❯'), 'model-defaults E composer ready', 60_000)
    await clientE.press('Ctrl+U')
    await clientE.submit('/new')
    const eager = await clientE.waitForSurfaceStatus(
      record => record.sessionOpen === true && typeof record.openSessionId === 'string',
      'model-defaults E official blank Session opened',
    )
    const eagerId = String(eager.openSessionId)
    expect(eagerId).not.toBe(sessionId)
    await scene.waitForHostSessionHeader(eagerId, 'model-defaults E durable blank header')
    const eagerEventsBefore = scene.sessionEvents(eagerId) ?? []
    expect(eagerEventsBefore.some(event => event.type === 'user/message' || event.type === 'turn/start')).toBe(false)
    expect(eagerEventsBefore.some(event => event.type === 'model/selection' || event.type === 'request/header')).toBe(false)
    const eagerFrameBefore = await waitForFrame(clientE,
      frame => footerText(frame).includes(`${PROVIDER}/${BASE_MODEL} @low`),
      'model-defaults E blank displays the real c1 default effort', 60_000)
    expect(footerText(eagerFrameBefore).includes(`${PROVIDER}/${BASE_MODEL} @low`)).toBe(true)

    const defaultSwitcher = await scene.startClient({
      label: 'model-defaults-default-switcher',
      ...clientDirectories(scene, 'model-defaults-default-switcher'),
    })
    uiClients.push(defaultSwitcher)
    const baselineFrame = await assertHostDefaultRoute(
      defaultSwitcher, BASE_MODEL, TARGET_MODEL, 'model-defaults switcher baseline',
    )
    expect(baselineFrame.includes('[low]')).toBe(true)
    const eventsBeforeDefaultSwitch = scene.sessionEvents(sessionId) ?? []
    await saveDefaultModel(defaultSwitcher, TARGET_MODEL, 'model-defaults switcher changes Host default')
    await assertHostDefaultRoute(defaultSwitcher, TARGET_MODEL, BASE_MODEL, 'model-defaults switched default readback')
    expect(profileUserDefaultModel(scene.installation.profileDir)).toEqual({
      provider: PROVIDER,
      model: TARGET_MODEL,
    })
    const eagerFrameAfter = await waitForFrame(clientE,
      frame => footerText(frame).includes(`${PROVIDER}/${TARGET_MODEL}`),
      'model-defaults E blank follows the new Host default without a prompt', 60_000)
    expect(footerText(eagerFrameAfter).includes('@low')).toBe(false)
    await waitForFrame(clientC, frame => footerText(frame).includes(`${PROVIDER}/${BASE_MODEL} @low`),
      'model-defaults C Footer keeps its recorded selection and display effort', 60_000)
    expect((await clientE.waitForSurfaceStatus(
      record => record.openSessionId === eagerId,
      'model-defaults E keeps the same blank Session across the peer default change',
    )).openSessionId).toBe(eagerId)
    expect((await clientC.waitForSurfaceStatus(
      record => record.openSessionId === sessionId,
      'model-defaults C keeps the same recorded Session across the peer default change',
    )).openSessionId).toBe(sessionId)
    const eagerEventsAfter = scene.sessionEvents(eagerId) ?? []
    expect(eagerEventsAfter.some(event => event.type === 'user/message' || event.type === 'turn/start')).toBe(false)
    expect(eagerEventsAfter.filter(event => event.type === 'model/selection' || event.type === 'request/header').length,
      'a default update must not write the blank Session').toBe(0)
    expect((await scene.sessionIds()).sort()).toEqual([...idsBefore, sessionId, eagerId].sort())
    const eventsAfterDefaultSwitch = scene.sessionEvents(sessionId) ?? []
    expect(eventsAfterDefaultSwitch.filter(event => event.type === 'model/selection').length,
      'a peer default change must not write a Session model selection').toBe(
      eventsBeforeDefaultSwitch.filter(event => event.type === 'model/selection').length,
    )
    expect(eventsAfterDefaultSwitch.filter(event => event.type === 'request/header').length,
      'a display refresh must not fabricate a model request').toBe(
      eventsBeforeDefaultSwitch.filter(event => event.type === 'request/header').length,
    )

    await exitClientNormally(defaultSwitcher, 'model-defaults-default-switcher')
    await exitClientNormally(clientE, 'model-defaults-e')
    await exitClientNormally(clientC, 'model-defaults-c')
    await scene.stopHost(host2)
  } catch (error) {
    testError = error
    throw error
  } finally {
    const teardownErrors: Error[] = []
    for (const client of [...uiClients].reverse()) {
      if (client.closed) continue
      try {
        await closeModelPanel(client, `${client.label} teardown`)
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
          'the model-defaults business test failed and its Scene cleanup also failed')
      }
      throw new AggregateError(teardownErrors,
        'the model-defaults business test passed but its Scene cleanup failed')
    }
  }
})
