/**
 * Packed Split-process qualification of the native PiTUI Worktree surface:
 * the real installed DSH Host compose the real worktree + worktreeUi rows over
 * one Supervisor-owned Git checkout, and the real Client drives the PiTUI Dock,
 * managed overlay, ordered first-submit hold, recovery controls, missing
 * checkout restoration and archived cleanup observation.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import {
  clientCatalogAppliedEpoch,
  createSplitProcessScene,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  type SplitProcessWorktreeBarrier,
  type SplitProcessWorktreeBarriers,
  waitForClientCatalogAppliedAfter,
} from '../../../support/split-process-fixture.ts'
import { composerDraft, matchesKnownDraft } from '../../../support/split-process-fixture.ts'
import { waitForConfirmedDirectory } from '../../../support/split-process-skills-ui.ts'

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
      throw new Error(`${label}: no matching frame within ${String(timeoutMs)}ms; frame=${JSON.stringify(frame.slice(-4000))}`)
    }
    await sleep(50)
  }
}

async function waitForText(client: SplitProcessClient, text: string, label: string, timeoutMs = 120_000): Promise<string> {
  return await waitForFrame(client, frame => frame.includes(text), `${label}: ${JSON.stringify(text)}`, timeoutMs)
}

async function waitForTextGone(client: SplitProcessClient, text: string, label: string, timeoutMs = 120_000): Promise<void> {
  await waitForFrame(client, frame => !frame.includes(text), `${label}: no ${JSON.stringify(text)}`, timeoutMs)
}

async function waitForWorktreeDockGone(client: SplitProcessClient, label: string): Promise<void> {
  const markers = ['New Worktree', 'Worktree Requested', 'Worktree ·', 'Message waiting for worktree']
  await waitForFrame(
    client,
    frame => markers.every(marker => !frame.includes(marker)),
    `${label}: Worktree Dock has zero rows`,
  )
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 120_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (predicate()) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: condition not met within ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

function cellOf(frame: string, needle: string, occurrence: 'first' | 'last' = 'last'): { row: number; col: number } {
  const lines = frame.split('\n')
  const indices = lines.flatMap((line, row) => line.includes(needle)
    ? [{ row, col: line.indexOf(needle) }]
    : [])
  const match = occurrence === 'first' ? indices[0] : indices.at(-1)
  if (match === undefined) {
    throw new Error(`${JSON.stringify(needle)} is not painted; frame=${JSON.stringify(frame.slice(-3000))}`)
  }
  return match
}

async function clickCell(
  client: SplitProcessClient,
  needle: string,
  label: string,
  offset = 1,
  occurrence: 'first' | 'last' = 'last',
): Promise<void> {
  const frame = await waitForFrame(client, candidate => candidate.includes(needle), `${label}: ${JSON.stringify(needle)} painted`)
  const at = cellOf(frame, needle, occurrence)
  await client.mouseClick(at.col + offset, at.row)
}

async function clickActionOnLine(
  client: SplitProcessClient,
  lineNeedle: string,
  actionText: string,
  label: string,
  offset = 2,
): Promise<void> {
  const frame = await waitForFrame(
    client,
    candidate => candidate.split('\n').some(line => line.includes(lineNeedle) && line.includes(actionText)),
    `${label}: ${JSON.stringify(lineNeedle)} line paints ${JSON.stringify(actionText)}`,
  )
  const lines = frame.split('\n')
  const row = lines.findIndex(line => line.includes(lineNeedle) && line.includes(actionText))
  const col = lines[row]!.indexOf(actionText)
  await client.mouseClick(col + offset, row)
}

async function enterDraft(client: SplitProcessClient, text: string, label: string): Promise<void> {
  await client.type(text)
  await waitForFrame(
    client,
    frame => matchesKnownDraft(composerDraft(frame), text),
    `${label}: exact draft ${JSON.stringify(text)}`,
  )
}

async function submitDraft(client: SplitProcessClient, text: string, label: string): Promise<void> {
  await enterDraft(client, text, label)
  await client.press('Enter')
}

function armBarrier(barrier: SplitProcessWorktreeBarrier): void {
  rmSync(barrier.release, { force: true })
  rmSync(barrier.entered, { force: true })
  writeFileSync(barrier.hold, 'hold\n', { mode: 0o600 })
}

async function waitBarrierEntered(barrier: SplitProcessWorktreeBarrier, label: string): Promise<void> {
  await waitForCondition(() => existsSync(barrier.entered), `${label}: Git barrier entered`)
}

function releaseBarrier(barrier: SplitProcessWorktreeBarrier): void {
  writeFileSync(barrier.release, 'release\n', { mode: 0o600 })
}

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return { home, cwd }
}

function durableEvents(scene: SplitProcessScene, sessionId: string): SessionEvent[] {
  return scene.sessionEvents(sessionId) ?? []
}

async function openEmptySession(scene: SplitProcessScene, client: SplitProcessClient, label: string): Promise<string> {
  const before = new Set(await scene.sessionIds())
  const priorCatalogEpoch = clientCatalogAppliedEpoch(scene, client)
  await client.submit('/new')
  const status = await client.waitForSurfaceStatus(
    record => record.sessionOpen === true && record.transport === 'connected'
      && record.surfaceMounted === true && typeof record.openSessionId === 'string'
      && !before.has(record.openSessionId),
    `${label}: empty /new Session opened`,
  )
  const sessionId = String(status.openSessionId)
  await scene.waitForHostSessionHeader(sessionId, `${label}: Session header`)
  await waitForClientCatalogAppliedAfter(scene, client, priorCatalogEpoch,
    `${label}: new Session transition catalog refresh settled`)
  expect(durableEvents(scene, sessionId).some(event => event.type === 'user/message' || event.type === 'turn/start'),
    `${label}: the supposedly empty Session has no authored work`).toBe(false)
  await waitForText(client, 'New Worktree [Alt+G]', `${label}: editable empty Session Dock`, 30_000)
  return sessionId
}

async function openWorktreeOverlay(
  client: SplitProcessClient,
  label: string,
  via: 'new' | 'manage' = 'new',
): Promise<void> {
  if (via === 'new') {
    await clickCell(client, 'New Worktree [Alt+G]', `${label}: New Worktree Dock click`, 2)
    await waitForText(client, 'Enable Worktree', `${label}: Setup overlay`)
    return
  }
  await clickActionOnLine(client, 'Worktree', 'Manage', `${label}: Worktree Manage Dock click`, 2)
  await waitForFrame(
    client,
    frame => frame.includes('Stop Creation') || frame.includes('Retry') || frame.includes('Restore Worktree')
      || frame.includes('Continue without Worktree') || frame.includes('Enable Worktree'),
    `${label}: managed recovery overlay`,
  )
}

function clearBarrier(barrier: SplitProcessWorktreeBarrier): void {
  rmSync(barrier.hold, { force: true })
  rmSync(barrier.entered, { force: true })
  rmSync(barrier.release, { force: true })
}

function releaseAllWorktreeBarriers(barriers: SplitProcessWorktreeBarriers | undefined): void {
  if (barriers === undefined) return
  for (const barrier of [barriers.checkRefFormatOrder, barriers.worktreeAdd, barriers.worktreeRemove]) {
    rmSync(barrier.hold, { force: true })
    writeFileSync(barrier.release, 'release\n', { mode: 0o600 })
  }
}

function gitFetchCount(invocations: string): number {
  if (!existsSync(invocations)) return 0
  return readFileSync(invocations, 'utf8').split('\n')
    .filter(line => line.includes('\x1ffetch\x1f')).length
}

function searchInputValue(frame: string): string | undefined {
  const row = frame.split('\n').find(line => line.startsWith('Search:'))
  if (row === undefined) return undefined
  return row.slice('Search:'.length).split(/\s{2,}/u)[0]?.trim()
}

async function focusSearchSession(client: SplitProcessClient, sessionId: string, label: string): Promise<void> {
  await client.press('/')
  await waitForText(client, 'Search all workspaces', `${label}: search entered`)
  await client.press('Ctrl+U')
  await waitForFrame(client, frame => searchInputValue(frame) === '', `${label}: search input cleared`)
  await client.type(sessionId)
  await waitForFrame(client, frame => frame.includes(`Search: ${sessionId}`), `${label}: search query painted`)
  await client.press('Enter')
  await waitForFrame(client, frame => {
    const selected = frame.split('\n').find(line => line.startsWith('> '))
    return frame.includes(`Search: ${sessionId}`)
      && selected !== undefined
      && (frame.includes('Return [Enter]') || frame.includes('Open [Enter]') || frame.includes('Unarchive [Enter]'))
  }, `${label}: Session row selected`)
}

function makeGitCheckout(scene: SplitProcessScene, name: string): string {
  const repo = join(scene.workDir, name)
  mkdirSync(repo, { recursive: true, mode: 0o700 })
  const git = (...args: string[]): void => {
    execFileSync('git', args, {
      cwd: repo,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
      stdio: 'pipe',
    })
  }
  git('init', '-b', 'main')
  git('config', 'user.name', 'Fixture Author')
  git('config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(repo, 'fixture.txt'), 'control repository\n', { mode: 0o600 })
  git('add', 'fixture.txt')
  git('commit', '-m', 'Initialize the control repository')
  return realpathSync(repo)
}

async function openInspectorToWorkspace(client: SplitProcessClient, label: string): Promise<string> {
  await client.press('F2')
  await waitForText(client, 'Session Inspector', `${label}: Inspector page painted`)
  await client.press('End')
  for (let step = 0; step < 16; step += 1) {
    const frame = await client.text()
    if (frame.includes('Workspace & dates')) return frame
    await client.press('PageUp')
    await waitForFrame(client, candidate => candidate !== frame, `${label}: Inspector scrolled up ${String(step + 1)}`)
  }
  throw new Error(`${label}: Workspace & dates did not become visible in the Inspector`)
}

async function waitForEvent(
  scene: SplitProcessScene,
  sessionId: string,
  predicate: (event: SessionEvent) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<{ event: SessionEvent; index: number; events: SessionEvent[] }> {
  const started = Date.now()
  for (;;) {
    const events = durableEvents(scene, sessionId)
    const index = events.findIndex(predicate)
    if (index >= 0) return { event: events[index]!, index, events }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching durable event; types=${JSON.stringify(events.map(event => event.type))}`)
    }
    await sleep(40)
  }
}

async function waitForEventAfter(
  scene: SplitProcessScene,
  sessionId: string,
  afterIndex: number,
  predicate: (event: SessionEvent) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<{ event: SessionEvent; index: number; events: SessionEvent[] }> {
  const started = Date.now()
  for (;;) {
    const events = durableEvents(scene, sessionId)
    for (let index = afterIndex + 1; index < events.length; index += 1) {
      if (predicate(events[index]!)) return { event: events[index]!, index, events }
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching durable event after index ${String(afterIndex)}; types=${JSON.stringify(events.map(event => event.type))}`)
    }
    await sleep(40)
  }
}

async function disposeScene(scene: SplitProcessScene, primary: unknown): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      const message = primary instanceof Error ? primary.message : String(primary)
      throw new AggregateError([primary, cleanupError], `Worktree split-process test and Scene cleanup both failed; primary=${message}`)
    }
    throw cleanupError
  }
}

test('a real Worktree request holds the first prompt until creation and enters the created checkout', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let armedBarriers: SplitProcessWorktreeBarriers | undefined
  try {
    const host: SplitProcessHostHandle = await scene.startHost({ scenario: 'worktree', enableWorktree: true })
    expect(host.worktreeRepo, 'Supervisor-owned Worktree repository').toBeTypeOf('string')
    const barriers = host.worktreeBarriers
    expect(barriers, 'Supervisor-owned Worktree Git barriers').toBeTruthy()
    armedBarriers = barriers!
    const dirs = clientDirectories(scene, 'worktree-main')
    const client = await scene.startClient({
      label: 'worktree-main',
      home: dirs.home,
      cwd: host.worktreeRepo!,
      cols: 120,
      rows: 36,
    })
    await waitForConfirmedDirectory(client, host.worktreeRepo!, 'worktree Client confirmed the Git Host directory')
    const sessionsBeforeNew = new Set(await scene.sessionIds())
    const sessionId = await openEmptySession(scene, client, 'ordered Worktree')

    // Real pointer journey through the managed overlay: Dock -> Setup -> Name
    // -> Apply -> Enable, with Git validation held to prove overlay close does
    // not cancel the admitted ordered write.
    await clickCell(client, 'New Worktree [Alt+G]', 'Dock action click', 2)
    await waitForText(client, 'Enable Worktree', 'Setup overlay')
    await clickCell(client, 'Name Automatic', 'Name row click', 1)
    await waitForText(client, 'Apply [Enter]', 'Name subpage')
    await client.type('p4b-order-proof')
    await waitForText(client, 'p4b-order-proof', 'typed Name input')
    await clickCell(client, 'Apply [Enter]', 'Apply click', 1)
    await waitForFrame(client, frame => frame.includes('Name p4b-order-proof') && frame.includes('Enable Worktree'),
      'Setup shows the committed local name draft')

    armBarrier(barriers!.checkRefFormatOrder)
    armBarrier(barriers!.worktreeAdd)
    await clickCell(client, 'Enable Worktree', 'Enable Worktree click', 2)
    await waitBarrierEntered(barriers!.checkRefFormatOrder, 'requestWorktree branch validation')
    await client.press('Escape')
    await waitForTextGone(client, 'Enable Worktree', 'overlay closed while the request ACK is still pending')

    const prompt = 'p4b order proof prompt'
    await submitDraft(client, prompt, 'first prompt submitted while request validation is held')
    // PR2 freezes the submitted draft until the write is accepted, so while
    // the ordered request holds the FIFO the Enter gesture is proven by the
    // pending acknowledgement with the exact frozen draft (or by the clear
    // once a broken ordering lets it run). Waiting only for the pre-submit
    // draft would race the client input; waiting for '' here would deadlock.
    await waitForFrame(
      client,
      frame => {
        const draft = composerDraft(frame)
        return draft === ''
          || (matchesKnownDraft(draft, prompt)
            && (frame.includes('Submitting…') || frame.includes('Queued…')))
      },
      'first prompt Enter admitted into the ordered FIFO',
    )
    expect(durableEvents(scene, sessionId).some(event => event.type === 'turn/start'),
      'the first prompt must wait behind the ordered worktree request').toBe(false)

    releaseBarrier(barriers!.checkRefFormatOrder)
    const request = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'plugin:worktree/request' && (event.data as any)?.action === 'request',
      'durable plugin:worktree/request',
    )
    expect((request.event.data as any)?.from, 'an untouched base submits the current branch ref')
      .toBe('refs/heads/main')
    const inbox = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'agent/inbox/spliced'
        && (event.data as any)?.target === 'next-turn'
        && Array.isArray((event.data as any)?.inserted)
        && (event.data as any).inserted.length > 0,
      'durable agent/inbox/spliced next-turn insertion',
    )
    await waitBarrierEntered(barriers!.worktreeAdd, 'worktree creation checkout')
    expect(request.index, 'request record precedes the queued first prompt').toBeLessThan(inbox.index)
    const eventsAtBarrier = durableEvents(scene, sessionId)
    expect(eventsAtBarrier.some(event => event.type === 'turn/start'),
      'zero turn/start while creation is held').toBe(false)
    await waitForText(client, 'Worktree', 'Dock progress during held creation')

    releaseBarrier(barriers!.worktreeAdd)
    const created = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'plugin:worktree/created',
      'durable plugin:worktree/created',
    )
    const createdData = created.event.data as any
    const createdPath = String(createdData?.path ?? '')
    expect(createdPath, 'created checkout path').toContain('p4b-order-proof')
    const rootChange = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'workspace-root/change' && (event.data as any)?.cwd === createdPath,
      'durable workspace-root/change into the created checkout',
    )
    const turnStart = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'turn/start',
      'first turn/start after creation',
    )
    expect(created.index, 'created record precedes the first turn').toBeLessThan(turnStart.index)
    expect(rootChange.index, 'workspace-root/change precedes the first turn').toBeLessThan(turnStart.index)
    const finished = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'turn/end',
      'first turn settled after creation',
    )
    const authored = finished.events.filter(event => event.type === 'user/message'
      && (event.data as any)?.source?.kind === 'user')
    expect(authored, 'exactly one authored prompt').toHaveLength(1)
    expect(JSON.stringify(authored[0]?.data), 'authored prompt text').toContain(prompt)
    expect(await scene.sessionIds(), 'no extra Session was created').toEqual([...sessionsBeforeNew, sessionId])
    await waitForWorktreeDockGone(client, 'Dock returns to zero rows after healthy creation')
    await client.exitGracefully()
  } catch (error) {
    primary = error
    throw error
  } finally {
    releaseAllWorktreeBarriers(armedBarriers)
    await disposeScene(scene, primary)
  }
})

test('Stop Creation keeps the waiting prompt for Retry, while Continue without Worktree lets it proceed in the project', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let armedBarriers: SplitProcessWorktreeBarriers | undefined
  try {
    const host = await scene.startHost({ scenario: 'worktree', enableWorktree: true })
    const barriers = host.worktreeBarriers!
    expect(barriers, 'Supervisor-owned Worktree Git barriers').toBeTruthy()
    armedBarriers = barriers
    const dirs = clientDirectories(scene, 'worktree-recovery')
    const client = await scene.startClient({
      label: 'worktree-recovery',
      home: dirs.home,
      cwd: host.worktreeRepo!,
      cols: 120,
      rows: 36,
    })
    await waitForConfirmedDirectory(client, host.worktreeRepo!, 'recovery Client confirmed the Git Host directory')

    // ── Stop Creation -> Retry recovers the same held prompt.
    const retrySession = await openEmptySession(scene, client, 'Stop Creation session')
    await openWorktreeOverlay(client, 'Stop Creation')
    await clickCell(client, 'Enable Worktree', 'Enable Worktree click', 2)
    await waitForText(client, 'Worktree Requested', 'Requested Dock row before first prompt')
    armBarrier(barriers.worktreeAdd)
    const retryPrompt = 'p4b stop creation retry prompt'
    await submitDraft(client, retryPrompt, 'held prompt for Stop Creation')
    await waitBarrierEntered(barriers.worktreeAdd, 'held creation checkout')
    await waitForEvent(
      scene,
      retrySession,
      event => event.type === 'agent/inbox/spliced'
        && (event.data as any)?.target === 'next-turn'
        && Array.isArray((event.data as any)?.inserted)
        && (event.data as any).inserted.length > 0,
      'Stop Creation queued prompt insertion',
    )
    expect(durableEvents(scene, retrySession).some(event => event.type === 'turn/start'),
      'held creation keeps the prompt before turn start').toBe(false)
    await openWorktreeOverlay(client, 'Stop Creation', 'manage')
    await waitForText(client, 'Stop Creation', 'Progress page offers Stop Creation')
    await clickCell(client, 'Stop Creation', 'Stop Creation click', 2)
    await waitForText(client, 'Continue without Worktree', 'Stopped page after Stop Creation')
    await waitForText(client, 'Worktree · Stopped', 'Dock paints Stopped')
    clearBarrier(barriers.worktreeAdd)
    await clickCell(client, '> Retry', 'Retry click from Stopped page', 2)
    const retryCreated = await waitForEvent(
      scene,
      retrySession,
      event => event.type === 'plugin:worktree/created',
      'created worktree after Stop Creation -> Retry',
    )
    const retryCreatedPath = String((retryCreated.event.data as any)?.path ?? '')
    expect(retryCreatedPath).toContain('.agents/worktrees/')
    const retryTurn = await waitForEvent(scene, retrySession, event => event.type === 'turn/start',
      'Retry turn starts after creation')
    expect(retryCreated.index).toBeLessThan(retryTurn.index)
    await waitForEvent(scene, retrySession, event => event.type === 'turn/end', 'Retry turn settled')
    const retryAuthored = durableEvents(scene, retrySession).filter(event => event.type === 'user/message'
      && (event.data as any)?.source?.kind === 'user')
    expect(retryAuthored, 'Stop Creation -> Retry keeps one authored prompt').toHaveLength(1)
    expect(JSON.stringify(retryAuthored[0]?.data)).toContain(retryPrompt)
    await waitForWorktreeDockGone(client, 'Retry Dock zero rows after creation')

    // ── Continue without Worktree cancels the request and proceeds in the project.
    const cancelSession = await openEmptySession(scene, client, 'Continue without Worktree session')
    await openWorktreeOverlay(client, 'Continue without Worktree')
    await clickCell(client, 'Enable Worktree', 'Enable Worktree click', 2)
    await waitForText(client, 'Worktree Requested', 'Requested Dock row for cancel')
    armBarrier(barriers.worktreeAdd)
    const cancelPrompt = 'p4b continue without worktree prompt'
    await submitDraft(client, cancelPrompt, 'held prompt for Continue without Worktree')
    await waitBarrierEntered(barriers.worktreeAdd, 'held creation checkout for cancel')
    await openWorktreeOverlay(client, 'Continue without Worktree', 'manage')
    await waitForText(client, 'Stop Creation', 'Progress page offers Stop Creation for cancel')
    await clickCell(client, 'Stop Creation', 'Stop Creation click for cancel', 2)
    await waitForText(client, 'Continue without Worktree', 'Stopped page offers Continue without Worktree')
    clearBarrier(barriers.worktreeAdd)
    await clickCell(client, 'Continue without Worktree', 'Continue without Worktree click', 2)
    const cancelRecord = await waitForEvent(
      scene,
      cancelSession,
      event => event.type === 'plugin:worktree/request' && (event.data as any)?.action === 'cancel',
      'durable cancel Worktree record',
    )
    const cancelTurn = await waitForEvent(scene, cancelSession, event => event.type === 'turn/start',
      'cancelled prompt proceeds in the project')
    expect(cancelRecord.index).toBeLessThan(cancelTurn.index)
    await waitForEvent(scene, cancelSession, event => event.type === 'turn/end', 'project turn settled')
    const cancelEvents = durableEvents(scene, cancelSession)
    expect(cancelEvents.some(event => event.type === 'plugin:worktree/created'),
      'Continue without Worktree creates no checkout').toBe(false)
    const cancelAuthored = cancelEvents.filter(event => event.type === 'user/message'
      && (event.data as any)?.source?.kind === 'user')
    expect(cancelAuthored, 'cancelled prompt authored once').toHaveLength(1)
    expect(JSON.stringify(cancelAuthored[0]?.data)).toContain(cancelPrompt)
    await client.exitGracefully()
  } catch (error) {
    primary = error
    throw error
  } finally {
    releaseAllWorktreeBarriers(armedBarriers)
    await disposeScene(scene, primary)
  }
})

test('a remote base fetch failure retries with fetch and then succeeds without fetch', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'worktree', enableWorktree: true })
    const barriers = host.worktreeBarriers!
    const dirs = clientDirectories(scene, 'worktree-fetch')
    const client = await scene.startClient({
      label: 'worktree-fetch',
      home: dirs.home,
      cwd: host.worktreeRepo!,
      cols: 120,
      rows: 36,
    })
    await waitForConfirmedDirectory(client, host.worktreeRepo!, 'fetch Client confirmed the Git Host directory')
    const sessionId = await openEmptySession(scene, client, 'remote fetch session')
    await openWorktreeOverlay(client, 'remote fetch')
    const setup = await waitForText(client, 'Base main', 'Setup Base row')
    const baseRow = cellOf(setup, 'Base main')
    await client.mouseClick(baseRow.col + 2, baseRow.row)
    await waitForText(client, 'origin/feature-remote', 'Base subpage lists the remote branch')
    await clickCell(client, 'origin/feature-remote', 'select remote base branch', 2)
    await waitForText(client, 'Base origin/feature-remote', 'Setup shows the selected remote base')
    await clickCell(client, 'Name Automatic', 'Name row click', 2)
    await waitForText(client, 'Apply [Enter]', 'Name subpage for remote fetch')
    await client.type('p4b-fetch-fail')
    await waitForText(client, 'p4b-fetch-fail', 'typed fetch failure branch name')
    await clickCell(client, 'Apply [Enter]', 'Apply fetch branch name', 2)
    await waitForText(client, 'Name p4b-fetch-fail', 'Setup shows fetch failure branch draft')
    await clickCell(client, 'Enable Worktree', 'Enable remote-base Worktree', 2)
    await waitForText(client, 'Worktree Requested · origin/feature-remote', 'Requested Dock row for remote base')
    await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'plugin:worktree/request'
        && (event.data as any)?.action === 'request'
        && (event.data as any)?.name === 'p4b-fetch-fail'
        && (event.data as any)?.from === 'refs/remotes/origin/feature-remote',
      'durable remote-base request record',
    )

    // Break the configured remote; the first creation's fetch fails.
    rmSync(barriers.remoteRepo, { recursive: true, force: true })
    const prompt = 'p4b remote fetch failure prompt'
    await submitDraft(client, prompt, 'prompt waiting for remote fetch failure')
    await waitForText(client, 'Worktree · Failed', 'Failed Dock after remote fetch failure')
    await waitForText(client, 'Message waiting for worktree', 'Failed Dock waiting subtitle')
    await openWorktreeOverlay(client, 'remote fetch failed', 'manage')
    await waitForText(client, 'Retry without fetch', 'Failed page offers Retry without fetch')
    const failedFrame = await client.text()
    expect(failedFrame, 'a remote fetch failure does not offer branch-exists rename').not.toContain('Change name & retry')
    const beforeRetryFetch = gitFetchCount(barriers.invocations)
    expect(beforeRetryFetch, 'the failed creation invoked the real fetch once').toBeGreaterThanOrEqual(1)
    await clickCell(client, '> Retry', 'Retry with fetch click', 2)
    await waitForCondition(() => gitFetchCount(barriers.invocations) > beforeRetryFetch,
      'Retry(fetch=true) invokes git fetch again')
    await waitForFrame(
      client,
      frame => frame.includes('Retry without fetch') && frame.includes('Message waiting for worktree'),
      'Failed page returns after the second fetch failure',
    )
    const beforeNoFetch = gitFetchCount(barriers.invocations)
    await clickCell(client, 'Retry without fetch', 'Retry without fetch click', 2)
    const created = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'plugin:worktree/created'
        && (event.data as any)?.branch === 'p4b-fetch-fail',
      'created checkout after Retry without fetch',
    )
    const createdPath = String((created.event.data as any)?.path ?? '')
    expect(createdPath).toContain('p4b-fetch-fail')
    expect(gitFetchCount(barriers.invocations), 'retry(fetch=false) did not invoke git fetch').toBe(beforeNoFetch)
    const rootChange = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'workspace-root/change' && (event.data as any)?.cwd === createdPath,
      'workspace-root/change after Retry without fetch',
    )
    const turnStart = await waitForEvent(scene, sessionId, event => event.type === 'turn/start',
      'turn starts after Retry without fetch')
    expect(created.index).toBeLessThan(turnStart.index)
    expect(rootChange.index).toBeLessThan(turnStart.index)
    await waitForEvent(scene, sessionId, event => event.type === 'turn/end', 'fetch recovery turn settled')
    const authored = durableEvents(scene, sessionId).filter(event => event.type === 'user/message'
      && (event.data as any)?.source?.kind === 'user')
    expect(authored, 'single authored prompt after fetch recovery').toHaveLength(1)
    expect(JSON.stringify(authored[0]?.data)).toContain(prompt)
    await waitForWorktreeDockGone(client, 'Dock zero rows after fetch recovery')
    await client.exitGracefully()
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})

test('a branch-exists creation failure offers Change name & retry and commits only the renamed branch', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'worktree', enableWorktree: true })
    const dirs = clientDirectories(scene, 'worktree-rename')
    const client = await scene.startClient({
      label: 'worktree-rename',
      home: dirs.home,
      cwd: host.worktreeRepo!,
      cols: 120,
      rows: 36,
    })
    await waitForConfirmedDirectory(client, host.worktreeRepo!, 'rename Client confirmed the Git Host directory')
    const sessionId = await openEmptySession(scene, client, 'branch-exists session')
    await openWorktreeOverlay(client, 'branch exists')
    await clickCell(client, 'Name Automatic', 'Name row click', 2)
    await waitForText(client, 'Apply [Enter]', 'Name subpage for collision')
    await client.type('p4b-collision')
    await waitForText(client, 'p4b-collision', 'typed collision branch name')
    await clickCell(client, 'Apply [Enter]', 'Apply collision branch name', 2)
    await waitForText(client, 'Name p4b-collision', 'Setup shows collision branch draft')
    await clickCell(client, 'Enable Worktree', 'Enable Worktree with colliding future branch', 2)
    await waitForText(client, 'Worktree Requested · main', 'Requested Dock row before creating colliding branch')
    await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'plugin:worktree/request'
        && (event.data as any)?.action === 'request'
        && (event.data as any)?.name === 'p4b-collision',
      'durable colliding request record',
    )
    execFileSync('git', ['-C', host.worktreeRepo!, 'branch', 'p4b-collision'], { stdio: 'pipe' })
    const prompt = 'p4b branch collision rename prompt'
    await submitDraft(client, prompt, 'prompt waiting for colliding branch failure')
    await waitForText(client, 'Worktree · Failed', 'Failed Dock after branch collision')
    await openWorktreeOverlay(client, 'collision failed', 'manage')
    await waitForText(client, 'Change name & retry', 'Failed page offers Change name & retry')
    await clickCell(client, 'Change name & retry', 'Change name & retry click', 2)
    await waitForText(client, 'Apply [Enter]', 'rename-retry Name subpage')
    await client.press('End')
    await client.press(...Array.from({ length: 'p4b-collision'.length }, () => 'Backspace'))
    await waitForFrame(client, frame => !frame.includes('p4b-collision'), 'renamed input cleared')
    await client.type('p4b-collision-renamed')
    await waitForText(client, 'p4b-collision-renamed', 'typed renamed branch')
    await clickCell(client, 'Apply [Enter]', 'Apply renamed branch', 2)
    const created = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'plugin:worktree/created'
        && (event.data as any)?.branch === 'p4b-collision-renamed',
      'created renamed checkout',
    )
    const createdPath = String((created.event.data as any)?.path ?? '')
    expect(createdPath).toContain('p4b-collision-renamed')
    const renamedRequest = durableEvents(scene, sessionId).filter(event => event.type === 'plugin:worktree/request'
      && (event.data as any)?.action === 'request' && (event.data as any)?.name === 'p4b-collision-renamed')
    expect(renamedRequest.length, 'rename-retry commits the renamed request').toBeGreaterThanOrEqual(1)
    const rootChange = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'workspace-root/change' && (event.data as any)?.cwd === createdPath,
      'workspace-root/change after rename retry',
    )
    const turnStart = await waitForEvent(scene, sessionId, event => event.type === 'turn/start',
      'turn starts after rename retry')
    expect(created.index).toBeLessThan(turnStart.index)
    expect(rootChange.index).toBeLessThan(turnStart.index)
    await waitForEvent(scene, sessionId, event => event.type === 'turn/end', 'rename-retry turn settled')
    const authored = durableEvents(scene, sessionId).filter(event => event.type === 'user/message'
      && (event.data as any)?.source?.kind === 'user')
    expect(authored, 'single authored prompt after rename retry').toHaveLength(1)
    expect(JSON.stringify(authored[0]?.data)).toContain(prompt)
    await waitForWorktreeDockGone(client, 'Dock zero rows after renamed creation')
    await client.exitGracefully()
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})

test('a removed worktree directory restores at its recorded path and can continue in the source project', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'worktree', enableWorktree: true })
    const dirs = clientDirectories(scene, 'worktree-missing')
    const client = await scene.startClient({
      label: 'worktree-missing',
      home: dirs.home,
      cwd: host.worktreeRepo!,
      cols: 120,
      rows: 36,
    })
    await waitForConfirmedDirectory(client, host.worktreeRepo!, 'missing Client confirmed the Git Host directory')
    const sessionId = await openEmptySession(scene, client, 'missing checkout session')
    await openWorktreeOverlay(client, 'missing checkout')
    await clickCell(client, 'Name Automatic', 'Name row click', 2)
    await waitForText(client, 'Apply [Enter]', 'Name subpage for missing checkout')
    await client.type('p4b-missing')
    await waitForText(client, 'p4b-missing', 'typed missing checkout branch')
    await clickCell(client, 'Apply [Enter]', 'Apply missing checkout branch', 2)
    await waitForText(client, 'Name p4b-missing', 'Setup shows missing checkout name')
    await clickCell(client, 'Enable Worktree', 'Enable Worktree for missing checkout', 2)
    await waitForText(client, 'Worktree Requested · main', 'Requested Dock before seed prompt')
    await submitDraft(client, 'p4b missing seed prompt', 'seed prompt creating the worktree')
    const created = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'plugin:worktree/created' && (event.data as any)?.branch === 'p4b-missing',
      'created checkout for missing test',
    )
    const createdPath = String((created.event.data as any)?.path ?? '')
    await waitForEvent(scene, sessionId, event => event.type === 'turn/end', 'seed turn settled in worktree')
    expect(existsSync(createdPath), 'created checkout exists on disk').toBe(true)
    await waitForWorktreeDockGone(client, 'healthy worktree Dock has zero rows')

    // Remove the checkout and its branch; the second prompt waits for
    // restoration and the Missing page reports the removed branch truthfully.
    rmSync(createdPath, { recursive: true, force: true })
    execFileSync('git', ['-C', host.worktreeRepo!, 'worktree', 'prune'], { stdio: 'pipe' })
    execFileSync('git', ['-C', host.worktreeRepo!, 'branch', '-D', 'p4b-missing'], { stdio: 'pipe' })
    const restorePrompt = 'p4b missing restore prompt'
    await submitDraft(client, restorePrompt, 'prompt waiting for missing worktree restoration')
    await waitForText(client, 'Worktree · Missing', 'Missing Dock after directory removal')
    await waitForText(client, 'Message waiting for worktree', 'Missing Dock waiting subtitle')
    await openWorktreeOverlay(client, 'missing restore', 'manage')
    await waitForText(client, 'Branch removed - will recreate at base commit', 'Missing page branch status')
    await clickCell(client, 'Restore Worktree', 'Restore Worktree click', 2)
    const restored = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'plugin:worktree/request' && (event.data as any)?.action === 'restored',
      'durable restored record',
    )
    expect(existsSync(createdPath), 'restore recreates the checkout directory').toBe(true)
    const restoreTurn = await waitForEventAfter(scene, sessionId, restored.index, event => event.type === 'turn/start',
      'restored prompt starts its turn')
    expect(restored.index).toBeLessThan(restoreTurn.index)
    await waitForEventAfter(scene, sessionId, restoreTurn.index, event => event.type === 'turn/end',
      'restored prompt turn settled')
    const checkBranch = execFileSync('git', ['-C', host.worktreeRepo!, 'show-ref', '--verify', '--hash', 'refs/heads/p4b-missing'],
      { encoding: 'utf8' }).trim()
    expect(checkBranch, 'restore recreated the removed branch').not.toBe('')
    await waitForWorktreeDockGone(client, 'restored healthy worktree Dock has zero rows')

    // Remove again and choose Continue in Project: the waiting prompt starts
    // in the source checkout without creating or restoring anything.
    rmSync(createdPath, { recursive: true, force: true })
    const continuePrompt = 'p4b missing continue in project prompt'
    await submitDraft(client, continuePrompt, 'prompt waiting for missing worktree decision')
    await waitForText(client, 'Worktree · Missing', 'Missing Dock before Continue in Project')
    await openWorktreeOverlay(client, 'missing continue', 'manage')
    await waitForText(client, 'Continue in Project', 'Missing page offers Continue in Project')
    await clickCell(client, 'Continue in Project', 'Continue in Project click', 2)
    const restoredIndex = durableEvents(scene, sessionId).findIndex(event => event.type === 'plugin:worktree/request'
      && (event.data as any)?.action === 'restored')
    const continued = await waitForEventAfter(
      scene,
      sessionId,
      restoredIndex,
      event => event.type === 'workspace-root/change'
        && (event.data as any)?.cwd === host.worktreeRepo,
      'workspace-root/change back to the source project',
    )
    const continueTurn = await waitForEventAfter(scene, sessionId, continued.index, event => event.type === 'turn/start',
      'continued prompt starts a turn in the source project')
    expect(continued.index).toBeLessThan(continueTurn.index)
    await waitForEventAfter(scene, sessionId, continueTurn.index, event => event.type === 'turn/end',
      'continued turn settled')
    const events = durableEvents(scene, sessionId)
    expect(events.filter(event => event.type === 'plugin:worktree/created'), 'Continue in Project creates nothing')
      .toHaveLength(1)
    expect(events.filter(event => event.type === 'plugin:worktree/request'
      && (event.data as any)?.action === 'restored'), 'Continue in Project restores nothing').toHaveLength(1)
    const authored = events.filter(event => event.type === 'user/message' && (event.data as any)?.source?.kind === 'user')
    expect(authored).toHaveLength(3)
    expect(JSON.stringify(authored.at(-1)?.data)).toContain(continuePrompt)
    await waitForWorktreeDockGone(client, 'source-project Dock has zero rows')
    await client.exitGracefully()
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})

test('archive observes worktree cleanup through the archived Inspector and unarchive retires the observation', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let armedBarriers: SplitProcessWorktreeBarriers | undefined
  try {
    const host = await scene.startHost({ scenario: 'worktree', enableWorktree: true })
    const barriers = host.worktreeBarriers!
    armedBarriers = barriers
    const dirs = clientDirectories(scene, 'worktree-archive')
    const client = await scene.startClient({
      label: 'worktree-archive',
      home: dirs.home,
      cwd: host.worktreeRepo!,
      cols: 120,
      rows: 36,
    })
    await waitForConfirmedDirectory(client, host.worktreeRepo!, 'archive Client confirmed the Git Host directory')
    const sessionId = await openEmptySession(scene, client, 'archive cleanup session')
    await openWorktreeOverlay(client, 'archive cleanup')
    await clickCell(client, 'Name Automatic', 'Name row click', 2)
    await waitForText(client, 'Apply [Enter]', 'Name subpage for archive cleanup')
    await client.type('p4b-archive')
    await waitForText(client, 'p4b-archive', 'typed archive branch name')
    await clickCell(client, 'Apply [Enter]', 'Apply archive branch name', 2)
    await waitForText(client, 'Name p4b-archive', 'Setup shows archive branch draft')
    await clickCell(client, 'Enable Worktree', 'Enable archive Worktree', 2)
    await waitForText(client, 'Worktree Requested · main', 'Requested Dock before archive seed')
    await submitDraft(client, 'p4b archive seed prompt', 'seed prompt creating archived worktree')
    const created = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'plugin:worktree/created' && (event.data as any)?.branch === 'p4b-archive',
      'created checkout for archive cleanup',
    )
    const createdPath = String((created.event.data as any)?.path ?? '')
    await waitForEvent(scene, sessionId, event => event.type === 'turn/end', 'archive seed turn settled')
    const historyBeforeArchive = durableEvents(scene, sessionId)
    expect(existsSync(createdPath), 'archive checkout exists before archive').toBe(true)

    // Open the real Session Workspace, search the current Session, hold the
    // real cleanup removal, and archive through the Session Actions page.
    await client.submit('/sessions')
    await waitForText(client, 'Sessions ·', 'Session Workspace opened before archive')
    await focusSearchSession(client, sessionId, 'archive target')
    armBarrier(barriers.worktreeRemove)
    await client.press('F3')
    await waitForText(client, 'Session Actions', 'Session Actions page for archive')
    await client.press('Down')
    await client.press('Enter')
    await waitBarrierEntered(barriers.worktreeRemove, 'archive cleanup git worktree removal')
    expect(existsSync(createdPath), 'held cleanup leaves the checkout on disk').toBe(true)

    // Archiving the current Session returns to the sessionless surface; open
    // the Workspace again, switch to the archived-only view, and search the
    // exact archived Session if the query did not survive.
    let frame = await client.text()
    if (!frame.includes('Sessions ·')) {
      await client.submit('/sessions')
      await waitForText(client, 'Sessions ·', 'Session Workspace reopened after archive')
      frame = await client.text()
    }
    await client.press('F4')
    await waitForText(client, 'View Options', 'archive View Options')
    await client.press('End')
    await client.press('Enter')
    await waitForFrame(client, candidate => !candidate.includes('View Options'), 'archived-only filter applied')
    frame = await client.text()
    if (!frame.includes(`Search: ${sessionId}`)) await focusSearchSession(client, sessionId, 'archived target')
    await waitForFrame(client, candidate => {
      const selected = candidate.split('\n').find(line => line.startsWith('> '))
      return candidate.includes(`Search: ${sessionId}`)
        && selected !== undefined
        && selected.includes('Archived ·')
        && candidate.includes('Unarchive [Enter]')
    }, 'archived Session row selected under Only')

    // Open the read-only archived Inspector; cleanup is still scheduled while
    // the Git removal barrier holds.
    await openInspectorToWorkspace(client, 'archived Session')
    await waitForFrame(client, candidate => candidate.includes('Worktree cleanup') && candidate.includes('Scheduled'),
      'archived Inspector shows Worktree cleanup Scheduled')
    await waitForFrame(client, candidate => candidate.includes('Worktree cleanup')
      && candidate.includes('p4b-archive'), 'archived Inspector shows Worktree branch facts')
    expect(existsSync(createdPath), 'checkout remains while cleanup is held').toBe(true)

    // Release the Git removal: the same Inspector observation settles Removed
    // and the filesystem proves the checkout was actually removed.
    releaseBarrier(barriers.worktreeRemove)
    await waitForFrame(client, candidate => candidate.includes('Worktree cleanup') && candidate.includes('Removed'),
      'archived Inspector cleanup settles Removed')
    await waitForCondition(() => !existsSync(createdPath), 'archive cleanup removed the checkout from disk')

    // Leave the Inspector, unarchive the row, restore Hide, and inspect the
    // unarchived Session: cleanup observation is retired (no cleanup fact).
    await client.press('Escape')
    await waitForFrame(client, candidate => {
      const selected = candidate.split('\n').find(line => line.startsWith('> '))
      return selected !== undefined && selected.includes('Archived ·') && candidate.includes('Unarchive [Enter]')
    }, 'archived row selected after leaving Inspector')
    await client.press('Enter')
    await waitForText(client, 'Session unarchived', 'Host unarchive ACK')
    expect(durableEvents(scene, sessionId), 'archive/unarchive do not mutate Session history')
      .toEqual(historyBeforeArchive)
    await client.press('F4')
    await waitForText(client, 'View Options', 'View Options to restore Hide')
    await client.press('Home')
    for (let step = 0; step < 5; step += 1) await client.press('Down')
    await client.press('Enter')
    await waitForFrame(client, candidate => {
      const selected = candidate.split('\n').find(line => line.startsWith('> '))
      return candidate.includes(`Search: ${sessionId}`) && selected !== undefined
        && !selected.includes('Archived ·')
        && (candidate.includes('Open [Enter]') || candidate.includes('Return [Enter]'))
    }, 'unarchived Session row returns under Hide')
    await openInspectorToWorkspace(client, 'unarchived Session')
    const unarchivedInspector = await waitForFrame(client, candidate => candidate.includes('p4b-archive'),
      'unarchived Inspector shows the Worktree branch')
    expect(unarchivedInspector, 'unarchived Inspector has no Worktree cleanup fact')
      .not.toContain('Worktree cleanup')
    for (let step = 0; step < 6; step += 1) {
      if (!(await client.text()).includes('Sessions ·')) break
      const before = await client.text()
      await client.press('Escape')
      await waitForFrame(client, candidate => candidate !== before, `Session Workspace Esc step ${String(step + 1)}`)
    }
    await waitForTextGone(client, 'Sessions ·', 'Session Workspace closed before exit')
    await client.signal('SIGTERM')
    const exit = await client.waitForExit(120_000)
    expect(exit.code, 'sessionless Client exits cleanly').toBe(0)
    expect(exit.signal).toBeNull()
    await client.close()
  } catch (error) {
    primary = error
    throw error
  } finally {
    releaseAllWorktreeBarriers(armedBarriers)
    await disposeScene(scene, primary)
  }
})

test('without the worktreeUi Host composition the Dock and /worktree stay absent in a Git checkout', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost()
    expect(host.worktreeRepo ?? null, 'an ordinary Host composes no Worktree fixture').toBeNull()
    const repo = makeGitCheckout(scene, 'ordinary-git-repo')
    const dirs = clientDirectories(scene, 'worktree-disabled')
    const client = await scene.startClient({
      label: 'worktree-disabled',
      home: dirs.home,
      cwd: repo,
      cols: 120,
      rows: 36,
    })
    await waitForConfirmedDirectory(client, repo, 'ordinary Host directory confirmed in Git checkout')
    const sessionsBefore = new Set(await scene.sessionIds())
    const priorCatalogEpoch = clientCatalogAppliedEpoch(scene, client)
    await client.submit('/new')
    const status = await client.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.transport === 'connected'
        && typeof record.openSessionId === 'string' && !sessionsBefore.has(record.openSessionId),
      'ordinary Host opened an empty Session in the Git checkout',
    )
    const sessionId = String(status.openSessionId)
    await scene.waitForHostSessionHeader(sessionId, 'ordinary Host Session header')
    await waitForClientCatalogAppliedAfter(scene, client, priorCatalogEpoch,
      'ordinary Host new Session transition catalog refresh settled')
    const frame = await waitForFrame(client, candidate => candidate.includes('❯')
      && !candidate.includes('New Worktree [Alt+G]'), 'ordinary Host paints no Worktree Dock')
    expect(frame).not.toContain('Worktree')
    await submitDraft(client, '/worktree', 'bare /worktree in disabled composition')
    await waitForText(client, 'Worktree is unavailable for the current session', 'local /worktree refusal')
    const events = durableEvents(scene, sessionId)
    expect(events.some(event => event.type === 'user/message' && (event.data as any)?.source?.kind === 'user'),
      'bare /worktree submits no user prompt').toBe(false)
    expect(events.some(event => event.type === 'turn/start'), 'bare /worktree starts no turn').toBe(false)
    expect(await scene.sessionIds(), 'bare /worktree creates no Session').toEqual([...sessionsBefore, sessionId])
    await client.exitGracefully()
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})

test('a non-Git checkout keeps the Worktree Dock and /worktree absent', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'worktree', enableWorktree: true })
    const dirs = clientDirectories(scene, 'worktree-nongit')
    const cwd = realpathSync(dirs.cwd)
    const client = await scene.startClient({
      label: 'worktree-nongit',
      home: dirs.home,
      cwd,
      cols: 120,
      rows: 36,
    })
    await waitForConfirmedDirectory(client, cwd, 'non-Git Client confirmed its Host directory')
    const sessionsBefore = new Set(await scene.sessionIds())
    const priorCatalogEpoch = clientCatalogAppliedEpoch(scene, client)
    await client.submit('/new')
    const status = await client.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.transport === 'connected'
        && typeof record.openSessionId === 'string' && !sessionsBefore.has(record.openSessionId),
      'non-Git Client opened an empty Session',
    )
    const sessionId = String(status.openSessionId)
    await scene.waitForHostSessionHeader(sessionId, 'non-Git Session header')
    await waitForClientCatalogAppliedAfter(scene, client, priorCatalogEpoch,
      'non-Git new Session transition catalog refresh settled')
    await waitForFrame(client, candidate => candidate.includes('❯') && !candidate.includes('New Worktree [Alt+G]'),
      'non-Git checkout paints no Worktree Dock')
    await submitDraft(client, '/worktree', 'bare /worktree in a non-Git checkout')
    await waitForText(client, 'Worktree is unavailable for the current session', 'non-Git /worktree refusal')
    const events = durableEvents(scene, sessionId)
    expect(events.some(event => event.type === 'plugin:worktree/request' || event.type === 'turn/start')).toBe(false)
    await client.exitGracefully()
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})

test('a normal Git session without a Worktree request runs in the source checkout unchanged', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'worktree', enableWorktree: true })
    const dirs = clientDirectories(scene, 'worktree-normal')
    const client = await scene.startClient({
      label: 'worktree-normal',
      home: dirs.home,
      cwd: host.worktreeRepo!,
      cols: 120,
      rows: 36,
    })
    await waitForConfirmedDirectory(client, host.worktreeRepo!, 'normal Client confirmed the Git Host directory')
    const sessionId = await openEmptySession(scene, client, 'normal no-request session')
    // The real PiTUI completion/policy composition advertises /worktree while
    // the live Host capability is available, and submitting it reaches the
    // shared Worktree overlay opener without creating a Session or worktree.
    await enterDraft(client, '/worktree', 'advertised /worktree draft')
    await waitForFrame(client, frame => frame.includes('/worktree') && frame.includes('Manage Main Session worktree'),
      'real PiTUI completions advertise /worktree with the live capability')
    await client.press('Enter')
    await waitForText(client, 'Enable Worktree', 'submitted /worktree opens the real Worktree overlay')
    await client.press('Escape')
    await waitForTextGone(client, 'Enable Worktree', '/worktree overlay closed before the normal prompt')
    const prompt = 'p4b normal no worktree request prompt'
    await submitDraft(client, prompt, 'normal no-request prompt')
    await waitForEvent(scene, sessionId, event => event.type === 'turn/end', 'normal no-request turn settled')
    const events = durableEvents(scene, sessionId)
    expect(events.some(event => event.type === 'plugin:worktree/request'
      || event.type === 'plugin:worktree/created'), 'no worktree record is written without a request').toBe(false)
    expect(events.some(event => event.type === 'workspace-root/change'
      && String((event.data as any)?.cwd ?? '').includes('.agents/worktrees')), 'no worktree directory change occurs').toBe(false)
    const authored = events.filter(event => event.type === 'user/message' && (event.data as any)?.source?.kind === 'user')
    expect(authored).toHaveLength(1)
    expect(JSON.stringify(authored[0]?.data)).toContain(prompt)
    await waitForWorktreeDockGone(client, 'normal started Session Dock has zero rows')
    await client.exitGracefully()
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})

test('the narrow 44-column fullscreen Worktree pointer journey stays within geometry and requests the worktree', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'worktree', enableWorktree: true })
    const dirs = clientDirectories(scene, 'worktree-narrow')
    const client = await scene.startClient({
      label: 'worktree-narrow',
      home: dirs.home,
      cwd: host.worktreeRepo!,
      cols: 44,
      rows: 20,
    })
    const assertFrameWidth = async (label: string): Promise<string> => {
      const frame = await waitForFrame(client, candidate => candidate.includes('❯'), `${label}: painted composer`)
      for (const line of frame.split('\n')) {
        expect(visibleWidth(line), `${label}: line fits 44 columns`).toBeLessThanOrEqual(44)
      }
      return frame
    }
    await waitForConfirmedDirectory(client, host.worktreeRepo!, 'narrow Client confirmed the Git Host directory')
    await assertFrameWidth('sessionless welcome')
    const sessionId = await openEmptySession(scene, client, 'narrow Worktree session')
    await assertFrameWidth('editable Session')
    await clickCell(client, 'New Worktree [Alt+G]', 'narrow Dock click', 2)
    await waitForText(client, 'Enable Worktree', 'narrow Setup overlay')
    await assertFrameWidth('Setup overlay')
    await clickCell(client, 'Name Automatic', 'narrow Name row click', 2)
    await waitForText(client, 'Apply [Enter]', 'narrow Name subpage')
    await client.type('p4b-narrow')
    await waitForText(client, 'p4b-narrow', 'narrow typed branch name')
    await clickCell(client, 'Apply [Enter]', 'narrow Apply click', 2)
    await waitForText(client, 'Name p4b-narrow', 'narrow Setup committed name')
    await clickCell(client, 'Enable Worktree', 'narrow Enable Worktree click', 2)
    await waitForText(client, 'Worktree Requested · main', 'narrow requested Dock row')
    await assertFrameWidth('requested Dock')
    const prompt = 'p4b narrow pointer prompt'
    await submitDraft(client, prompt, 'narrow prompt')
    const created = await waitForEvent(
      scene,
      sessionId,
      event => event.type === 'plugin:worktree/created' && (event.data as any)?.branch === 'p4b-narrow',
      'narrow created checkout',
    )
    expect(String((created.event.data as any)?.path ?? '')).toContain('p4b-narrow')
    await waitForEvent(scene, sessionId, event => event.type === 'turn/end', 'narrow turn settled')
    await waitForWorktreeDockGone(client, 'narrow healthy Dock returns to zero rows')
    await assertFrameWidth('created Session')
    await client.exitGracefully()
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})
