import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import {
  clientCatalogAppliedEpoch,
  createSplitProcessScene,
  composerDraft,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  type SessionEvent,
  waitForClientCatalogAppliedAfter,
} from '../../../support/split-process-fixture.ts'

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  waitForC1WorkEvent(
    root: string,
    predicate: (event: Record<string, any>) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<Record<string, any>>
}

const sessionHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-sessions.mjs')).href
) as {
  sha16(value: string): string
}

interface TextSurface {
  text(): Promise<string>
}

async function disposeScene(scene: SplitProcessScene, primary: unknown, label: string): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], `${label}: the business test and its Scene cleanup both failed`)
    }
    throw cleanupError
  }
}

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return { home, cwd }
}

function releaseFile(path: string, label: string): void {
  writeFileSync(path, 'release\n', { mode: 0o600, flag: 'wx' })
}

async function waitFrame(surface: TextSurface, text: string, label: string, timeoutMs = 120_000): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await surface.text()
    if (frame.includes(text)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the current frame never showed ${JSON.stringify(text)}; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

async function waitFrameOrder(
  surface: TextSurface,
  prompt: string,
  answer: string,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await surface.text()
    const promptAt = frame.lastIndexOf(prompt)
    const answerAt = frame.lastIndexOf(answer)
    if (promptAt >= 0 && answerAt > promptAt) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the current frame never painted ${JSON.stringify(answer)} after ${JSON.stringify(prompt)}`)
    }
    await sleep(50)
  }
}

async function waitForRecordAfter(
  client: SplitProcessClient,
  afterIndex: number,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const record = client.readRecords().slice(afterIndex).find(predicate)
    if (record !== undefined) return record
    const state = await client.state()
    if (state.exited) throw new Error(`${label}: the Client exited before the expected official record`)
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: no matching after-boundary record`)
    await sleep(25)
  }
}

async function waitForSurfaceStatusAfter(
  client: SplitProcessClient,
  afterIndex: number,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const status = client.readRecords().slice(afterIndex)
      .filter(record => record?.m4b2s === 'surface-status')
      .find(predicate)
    if (status !== undefined) return status
    const state = await client.state()
    if (state.exited) throw new Error(`${label}: the Client exited before the expected surface status`)
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: no matching after-boundary surface status`)
    await sleep(25)
  }
}

function messageText(message: Record<string, any> | undefined): string {
  return (message?.content ?? [])
    .map((part: Record<string, any>) => part?.type === 'text' && typeof part.text === 'string' ? part.text : '')
    .join('')
}

function userText(event: SessionEvent): string {
  return messageText(event.data)
}

function isHumanUserEvent(event: SessionEvent): boolean {
  return event.type === 'user/message' && event.data?.source?.kind === 'user'
}

function humanUserTexts(events: SessionEvent[]): string[] {
  return events.filter(isHumanUserEvent).map(userText)
}

function expectHumanPromptCount(events: SessionEvent[], text: string, expected: number): void {
  const matching = events.filter(event => event.type === 'user/message' && userText(event) === text)
  expect(matching.filter(isHumanUserEvent), `human-authored occurrences of ${JSON.stringify(text)}`).toHaveLength(expected)
  expect(
    matching.filter(event => !isHumanUserEvent(event)).map(event => event.data?.source?.kind ?? 'missing'),
    `a non-human or unknown source wrote the authored business prompt ${JSON.stringify(text)}`,
  ).toEqual([])
}

function assistantText(event: SessionEvent): string {
  return messageText(event.data?.message)
}

function eventSeq(event: SessionEvent | undefined): number | undefined {
  const seq = (event as Record<string, any> | undefined)?.seq
  return typeof seq === 'number' ? seq : undefined
}

function headerCwd(event: SessionEvent): string | undefined {
  const cwd = (event as Record<string, any>).cwd
  return typeof cwd === 'string' ? cwd : undefined
}

function composerDraftOf(frame: string): string | undefined {
  return composerDraft(frame)
}

async function exitChat(client: SplitProcessClient, label: string, from = ''): Promise<void> {
  if (!client.closed) await client.exitGracefully(from)
  const facts = await client.close()
  expect(facts.code, `${label}: exit code`).toBe(0)
  expect(facts.signal, `${label}: exit signal`).toBeNull()
}

function assertClientHost(client: SplitProcessClient, host: SplitProcessHostHandle): void {
  expect(client.ready.hostPid).toBe(host.ready.localHost.hostPid)
  expect(client.ready.instanceId).toBe(host.ready.localHost.instanceId)
  expect(client.ready.scopeId).toBe(host.ready.localHost.scopeId)
  expect(client.ready.buildId).toBe(host.ready.localHost.buildId)
}

async function assertClientOwners(client: SplitProcessClient, count: 0 | 1): Promise<Record<string, any>> {
  const record = client.readRecords().find(value => value?.m4a0 === 'ready' && value.pid === client.ready.businessPid)
  expect(record, 'the real Client ready record').toBeDefined()
  for (const owner of ['typert', 'connection', 'remote', 'fileUpload', 'sessions', 'jobs']) {
    expect(record?.owners?.[owner], `${owner} owner count`).toBe(count)
  }
  expect(record?.privateNamespaces, 'private Domain namespace count').toBe(3)
  return record!
}

async function startHeldSession(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  client: SplitProcessClient,
  prompt: string,
  label: string,
): Promise<string> {
  const before = new Set(await scene.sessionIds())
  await client.type(prompt)
  await waitFrame(client, prompt, `${label}: typed draft`)
  await client.submit()
  const sessionId = await scene.waitForNewSessionId(before, `${label}: Session id`)
  await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/start', `${label}: turn/start`)
  await fixtureHelpers.waitForC1WorkEvent(
    host.workloadRoot!,
    event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
    `${label}: held Turn`,
  )
  return sessionId
}

async function waitForTurnSettlement(
  scene: SplitProcessScene,
  sessionId: string,
  afterIndex: number,
  prompt: string,
  answer: string,
  label: string,
): Promise<{ user: SessionEvent; start: SessionEvent; end: SessionEvent; assistant: SessionEvent }> {
  const user = await scene.waitForSessionEvent(sessionId, afterIndex,
    event => isHumanUserEvent(event) && userText(event) === prompt,
    `${label}: durable human user/message`)
  const userSeq = eventSeq(user)
  expect(userSeq, `${label}: durable user sequence`).toBeTypeOf('number')
  let start: SessionEvent | undefined
  const started = Date.now()
  while (Date.now() - started < 120_000) {
    start = (scene.sessionEvents(sessionId) ?? [])
      .filter(event => event.type === 'turn/start' && (eventSeq(event) ?? Number.POSITIVE_INFINITY) < userSeq!)
      .at(-1)
    if (start !== undefined) break
    await sleep(25)
  }
  expect(start, `${label}: enclosing turn/start`).toBeDefined()
  const turn = start!.data?.turn
  expect(turn, `${label}: numeric turn identity`).toBeTypeOf('number')
  const end = await scene.waitForSessionEvent(sessionId, afterIndex,
    event => event.type === 'turn/end' && event.data?.turn === turn,
    `${label}: matching turn/end`)
  const assistant = await scene.waitForSessionEvent(sessionId, afterIndex,
    event => event.type === 'assistant/message' && event.data?.turn === turn
      && assistantText(event).includes(answer),
    `${label}: durable assistant/message in the same Turn`)
  return { user, start: start!, end, assistant }
}

async function submitSettledPrompt(
  scene: SplitProcessScene,
  client: SplitProcessClient,
  sessionId: string,
  prompt: string,
  answer: string,
  label: string,
): Promise<{ boundary: number; turn: Awaited<ReturnType<typeof waitForTurnSettlement>> }> {
  const boundary = (scene.sessionEvents(sessionId) ?? []).length
  await client.type(prompt)
  await waitFrame(client, prompt, `${label}: typed draft`)
  await client.submit()
  const turn = await waitForTurnSettlement(scene, sessionId, boundary, prompt, answer, label)
  await waitFrameOrder(client, prompt, answer, `${label}: painted settlement`)
  return { boundary, turn }
}

test('two real Clients create isolated Sessions in their own launch workspaces and navigation keeps the captured Workspace', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let clientA: SplitProcessClient | undefined
  let clientB: SplitProcessClient | undefined
  let primary: unknown
  try {
    const directoriesA = clientDirectories(scene, 'workspace-a')
    mkdirSync(join(directoriesA.cwd, 'dist'), { recursive: true, mode: 0o700 })
    writeFileSync(join(directoriesA.cwd, 'ws2-host-marker.txt'), 'client-workspace-A\n', { mode: 0o600, flag: 'wx' })
    writeFileSync(join(directoriesA.cwd, 't36notes.md'), 'private file reference\n', { mode: 0o600, flag: 'wx' })
    writeFileSync(join(directoriesA.cwd, 'dist', 't36only-scoped.js'), 'x\n', { mode: 0o600, flag: 'wx' })
    writeFileSync(join(scene.installation.base.env.HOME!, 't36home-note.md'), 'private home reference\n', { mode: 0o600, flag: 'wx' })
    host = await scene.startHost({ scenario: 'long-turn' })
    clientA = await scene.startClient({ label: 'workspace-a', ...directoriesA })
    assertClientHost(clientA, host)
    await assertClientOwners(clientA, 1)
    expect(clientA.ready.sessionOpen).toBe(false)
    await waitFrame(clientA, 'type a message to start a session', 'A: sessionless Welcome')

    const sessionA = await startHeldSession(scene, host, clientA, 'session a', 'A')
    const beforeReleaseA = scene.sessionEvents(sessionA) ?? []
    expect(beforeReleaseA.some(event => event.type === 'turn/end')).toBe(false)
    releaseFile(host.holdReleasePath!, 'A: release held Turn')
    await waitForTurnSettlement(scene, sessionA, 0, 'session a', 'long-turn answer', 'A')
    const headerA = await scene.waitForHostSessionHeader(sessionA, 'A: durable header')
    expect(headerCwd(headerA)).toBe(directoriesA.cwd)

    const directoriesB = clientDirectories(scene, 'workspace-b')
    writeFileSync(join(directoriesB.cwd, 'ws2-host-marker.txt'), 'client-workspace-B\n', { mode: 0o600, flag: 'wx' })
    clientB = await scene.startClient({ label: 'workspace-b', ...directoriesB, privateRpcProof: true })
    assertClientHost(clientB, host)
    await assertClientOwners(clientB, 1)
    expect(clientB.ready.businessPid).not.toBe(clientA.ready.businessPid)
    await waitFrame(clientB, 'type a message to start a session', 'B: sessionless Welcome')
    const beforeB = new Set(await scene.sessionIds())
    await clientB.submit('session b')
    const sessionB = await scene.waitForNewSessionId(beforeB, 'B: distinct Session id')
    expect(sessionB).not.toBe(sessionA)
    await waitForTurnSettlement(scene, sessionB, 0, 'session b', 'long-turn answer', 'B')
    const headerB = await scene.waitForHostSessionHeader(sessionB, 'B: durable header')
    expect(headerCwd(headerB)).toBe(directoriesB.cwd)

    const eventsA = scene.sessionEvents(sessionA) ?? []
    const eventsB = scene.sessionEvents(sessionB) ?? []
    expect(humanUserTexts(eventsA)).toEqual(['session a'])
    expect(humanUserTexts(eventsB)).toEqual(['session b'])
    expectHumanPromptCount(eventsA, 'session a', 1)
    expectHumanPromptCount(eventsB, 'session b', 1)
    expect((await clientA.text()).includes('session b')).toBe(false)
    expect((await clientB.text()).includes('session a')).toBe(false)

    // The second Client already has a distinct launch Workspace. Reuse its
    // mounted private Remotes for both the own-Workspace and cross-Workspace
    // observations instead of starting a third identical Client.
    const ownProofBoundary = clientB.readRecords().length
    await clientB.signal('SIGUSR2')
    const ownProof = await waitForRecordAfter(clientB, ownProofBoundary,
      record => record?.m4b2s === 'qualification' && record.op === 'private-rpc-proof'
        && record.sessionId === sessionB,
      'B: own-Workspace private proof')
    expect(ownProof.workspaceMatchesClientCwd).toBe(true)
    expect(ownProof.workspacePathDigest).toBe(sessionHelpers.sha16(directoriesB.cwd))
    expect(ownProof.workspaceListCwdDigest).toBe(sessionHelpers.sha16(directoriesB.cwd))
    expect(ownProof.workspaceSessionDigests).toContain(sessionHelpers.sha16(sessionB))
    expect(ownProof.workspaceMarkerText).toBe('client-workspace-B')

    const resumeBoundary = clientB.readRecords().length
    const priorResumeCatalogEpoch = clientCatalogAppliedEpoch(scene, clientB)
    await clientB.submit(`/resume ${sessionA}`)
    const resumed = await waitForSurfaceStatusAfter(clientB, resumeBoundary,
      record => record.sessionOpen === true && record.openSessionId === sessionA,
      'B: resumed A from another launch Workspace')
    expect(resumed.surfaceMounted).toBe(true)
    await waitFrame(clientB, 'session a', 'B: resumed A history')
    await waitForClientCatalogAppliedAfter(scene, clientB, priorResumeCatalogEpoch,
      'B: resumed A transition catalog refresh settled')
    const crossNewBoundary = clientB.readRecords().length
    const priorNewCatalogEpoch = clientCatalogAppliedEpoch(scene, clientB)
    await clientB.submit('/new')
    const crossOpened = await waitForSurfaceStatusAfter(clientB, crossNewBoundary,
      record => record.sessionOpen === true && typeof record.openSessionId === 'string'
        && record.openSessionId !== sessionA && record.openSessionId !== sessionB,
      'B: /new from A')
    const sessionD = String(crossOpened.openSessionId)
    await waitForClientCatalogAppliedAfter(scene, clientB, priorNewCatalogEpoch,
      'B: /new transition catalog refresh settled')
    await submitSettledPrompt(scene, clientB, sessionD, 'session d', 'long-turn answer', 'D')
    const headerD = await scene.waitForHostSessionHeader(sessionD, 'D: durable header')
    expect(headerCwd(headerD)).toBe(headerCwd(headerA))

    const proofBoundary = clientB.readRecords().length
    await clientB.signal('SIGUSR2')
    const crossProof = await waitForRecordAfter(clientB, proofBoundary,
      record => record?.m4b2s === 'qualification' && record.op === 'private-rpc-proof',
      'B: cross-Workspace private proof')
    expect(crossProof.sessionId).toBe(sessionD)
    expect(crossProof.workspaceMatchesClientCwd).toBe(false)
    expect(crossProof.workspacePathDigest).toBe(sessionHelpers.sha16(directoriesA.cwd))
    expect(crossProof.workspaceListCwdDigest).toBe(sessionHelpers.sha16(directoriesA.cwd))
    expect(crossProof.workspaceMarkerText).toBe('client-workspace-A')
    // The files exist only in A's Workspace and the Host home, not B's launch
    // directories. The already-mounted private Remotes must read the captured
    // Session's Host authority after navigation.
    expect(crossProof.terminalKind).toBe('snapshot')
    expect(crossProof.owners?.sessions).toBe(1)
    expect(crossProof.privateNamespaces).toBe(3)
    expect(crossProof.bareOfficial).toBe(true)
    expect(crossProof.officialEmpty).toBe(true)
    expect(crossProof.officialExcludesDist).toBe(true)
    expect(crossProof.scopedHostScanner).toBe(true)
    expect(crossProof.homeAbsolute).toBe(true)
    const rows = Array.isArray(crossProof.workspaceRows) ? crossProof.workspaceRows : []
    const rowA = rows.find(row => row.pathDigest === sessionHelpers.sha16(directoriesA.cwd))
    const rowB = rows.find(row => row.pathDigest === sessionHelpers.sha16(directoriesB.cwd))
    expect(rowA?.sessionDigests).toContain(sessionHelpers.sha16(sessionA))
    expect(rowA?.sessionDigests).toContain(sessionHelpers.sha16(sessionD))
    expect(rowB?.sessionDigests).toContain(sessionHelpers.sha16(sessionB))
    expect(headerCwd(await scene.waitForHostSessionHeader(sessionA, 'A: header after navigation'))).toBe(headerCwd(headerA))
    expect(headerCwd(await scene.waitForHostSessionHeader(sessionB, 'B: header after cross-Workspace /new'))).toBe(headerCwd(headerB))
    const bCloseBoundary = clientB.readRecords().length
    await exitChat(clientB, 'B')
    const bClosed = await waitForRecordAfter(clientB, bCloseBoundary,
      record => record?.m4b2s === 'client-closed', 'B: client-closed')
    for (const owner of ['typert', 'connection', 'remote', 'fileUpload', 'sessions', 'jobs']) {
      expect(bClosed.owners?.[owner], `B: ${owner} released`).toBe(0)
    }
    expect(bClosed.activeWrappers).toBe(0)
    expect(bClosed.liveSockets).toBe(0)
    expect((await clientA.state()).exited).toBe(false)
    expect((await scene.hostStatus(host)).localHost.instanceId).toBe(host.ready.localHost.instanceId)

    await exitChat(clientA, 'A')
    await scene.stopHost(host)
    host = undefined
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'workspace isolation')
  }
})

test('a dropped prompt ACK reconciles once through the live Host without replaying the write', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'long-turn' })
    const seed = await scene.startClient({ label: 'ack-seed', ...clientDirectories(scene, 'ack-seed') })
    const sessionId = await startHeldSession(scene, host, seed, 'ack seed', 'seed')
    releaseFile(host.holdReleasePath!, 'seed: release held Turn')
    await waitForTurnSettlement(scene, sessionId, 0, 'ack seed', 'long-turn answer', 'seed')
    await exitChat(seed, 'seed')

    client = await scene.startClient({
      label: 'ack-drop',
      ...clientDirectories(scene, 'ack-drop'),
      sessionId,
      dropPromptAck: true,
    })
    assertClientHost(client, host)
    const token = 'ackdrop live host'
    await client.type(token)
    await waitFrame(client, token, 'ACK-drop: exact draft')
    const boundary = (scene.sessionEvents(sessionId) ?? []).length
    await client.submit()
    await client.waitForRecord(record => record?.m4b2s === 'qualification' && record.op === 'prompt-ack-dropped',
      'ACK-drop: real post-Host receipt witness')
    const turn = await waitForTurnSettlement(scene, sessionId, boundary, token, 'long-turn answer', 'ACK-drop')
    expect(turn.user.data?.id, 'the durable user occurrence identity').toBeTypeOf('string')

    let disposition: 'accepted' | 'unknown' | undefined
    const started = Date.now()
    while (Date.now() - started < 120_000) {
      const frame = await client.text()
      const draft = composerDraftOf(frame)
      if (draft === undefined) throw new Error('ACK-drop: the current frame has no single-line composer draft')
      const pending = frame.includes('Submitting…') || frame.includes('Queued…')
      if (!pending && draft === '') {
        expect(frame.includes('indeterminate')).toBe(false)
        disposition = 'accepted'
        break
      }
      if (!pending && draft === token && frame.includes('indeterminate')) {
        disposition = 'unknown'
        break
      }
      await sleep(50)
    }
    expect(disposition, 'ACK-drop: one legal settled Composer disposition').toBeDefined()
    expect(client.readRecords().filter(record => record?.m4b2s === 'qualification'
      && record.op === 'prompt-ack-dropped')).toHaveLength(1)
    await exitChat(client, 'ACK-drop', disposition === 'unknown' ? token : '')
    client = undefined

    const fresh = await scene.startClient({
      label: 'ack-reconcile',
      ...clientDirectories(scene, 'ack-reconcile'),
      sessionId,
    })
    assertClientHost(fresh, host)
    await waitFrame(fresh, token, 'fresh Client: reconciled history')
    const finalEvents = scene.sessionEvents(sessionId) ?? []
    expectHumanPromptCount(finalEvents, token, 1)
    expect(finalEvents.filter(event => isHumanUserEvent(event) && userText(event) === token)).toHaveLength(1)
    await exitChat(fresh, 'fresh Client')
    expect((await scene.hostStatus(host)).localHost.instanceId).toBe(host.ready.localHost.instanceId)
    await scene.stopHost(host)
    host = undefined
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'live-Host ACK recovery')
  }
})

test('refuses an absent installed Client Domain module and restores the same Host', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let primary: unknown
  try {
    host = await scene.startHost()
    const sessionsBefore = await scene.sessionIds()
    const fault = await scene.setInstallationFault('client-domain-module-absent')
    expect(fault.fault).toBe('client-domain-module-absent')
    const failure = await scene.startClientFailure({
      label: 'missing-domain', ...clientDirectories(scene, 'missing-domain'),
      expectedFailure: 'client-domain-module-absent',
    })
    expect(failure.hostPid).toBe(host.ready.localHost.hostPid)
    expect(failure.hostInstanceId).toBe(host.ready.localHost.instanceId)
    expect(failure.exit).toEqual({ code: 1, signal: null })
    expect(failure.terminal).toEqual({ kind: 'native', code: 1, signal: null })
    expect(failure.failure.moduleAbsent).toBe(true)
    expect((await scene.sessionIds()).sort()).toEqual([...sessionsBefore].sort())
    expect((await scene.hostStatus(host)).localHost.instanceId).toBe(host.ready.localHost.instanceId)

    await scene.restoreInstallation()
    const restored = await scene.startClient({
      label: 'missing-domain-restored', ...clientDirectories(scene, 'missing-domain-restored'),
    })
    expect(restored.ready.surfaceMounted).toBe(true)
    assertClientHost(restored, host)
    await exitChat(restored, 'restored Domain Client')
    expect((await scene.hostStatus(host)).localHost.instanceId).toBe(host.ready.localHost.instanceId)
    await scene.stopHost(host)
    host = undefined
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'missing Client Domain module')
  }
})
