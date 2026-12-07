import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { expect, test } from 'vitest'

import { readOfficialClientRecords } from '../../../support/split-process-client.ts'
import {
  createSplitProcessScene,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { submitLine } from '../../../support/split-process-skills-ui.ts'

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  readC1WorkEvents(root: string): WorkEvent[]
  waitForC1WorkEvent(root: string, predicate: (event: WorkEvent) => boolean, label: string, timeoutMs?: number): Promise<WorkEvent>
}

/** Two plain Left presses must land inside the editor's frozen 600ms latch window. */
const LEFT_GESTURE_GAP_MS = 100

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const home = join(scene.workDir, 'clients', label, 'home')
  // Distinct Client homes, one shared Host workspace: the sibling Session must
  // be a real row of the same grouped Session Workspace.
  const cwd = join(scene.workDir, 'client-workspace')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return { home, cwd }
}

function shortSessionId(id: string): string {
  return id.replace(/^session[-_]/i, '').slice(0, 8)
}

/** Fence a prompt commit on the painted draft and the exact durable occurrence. */
async function submitAuthoredPrompt(
  scene: SplitProcessScene,
  client: SplitProcessClient,
  sessionId: string,
  prompt: string,
  label: string,
): Promise<number> {
  const cut = durableEvents(scene, sessionId).length
  // The fresh sessionless Client's screen being mounted is not composer
  // readiness. Prove the ordinary empty editor seat first, type the complete
  // caller-known prompt through the real keyboard path, prove the painted
  // target prefix, then send ONE Enter. The exact durable occurrence below
  // proves the full target text even when the composer ellipsizes its paint.
  await waitForEmptyComposer(client, `${label}: editor seat ready`)
  await client.type(prompt)
  await waitForComposerPrefix(client, prompt.slice(0, 8), `${label}: authored prompt in the composer`)
  await client.press('Enter')
  await scene.waitForSessionEvent(sessionId, cut,
    event => event.type === 'user/message' && Array.isArray(event.data?.content)
      && event.data.content.some((part: Record<string, any>) => part?.text === prompt),
    `${label}: exact authored occurrence`)
  return cut
}

async function waitFrame(
  client: SplitProcessClient,
  text: string,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (frame.includes(text)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: ${JSON.stringify(text)} was not painted; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(25)
  }
}

async function waitFrameGone(client: SplitProcessClient, text: string, label: string, timeoutMs = 120_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (!(await client.text()).includes(text)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: ${JSON.stringify(text)} remained painted; frame=${JSON.stringify((await client.text()).slice(-2000))}`)
    }
    await sleep(25)
  }
}

async function waitFramePredicate(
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
      throw new Error(`${label}: no matching painted frame; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(25)
  }
}

function sessionRow(frame: string, sessionId: string): string | undefined {
  const token = shortSessionId(sessionId)
  const boundary = (line: string): boolean => {
    const at = line.indexOf(token)
    if (at < 0) return false
    const before = line[at - 1]
    const after = line[at + token.length]
    return (before === undefined || before === ' ')
      && (after === undefined || after === ' ')
  }
  const lines = frame.split('\n')
  // A titled selected row may paint its short id only in the right Overview on
  // the SAME physical line. The selected left row is unambiguous.
  const selected = lines.find(line => line.startsWith('>   ') && boundary(line))
  if (selected !== undefined) return selected
  // Non-selected rows: exact id in the left tree column. A right-pane id is
  // past the left column and never wins this locator.
  return lines.find(line => line.startsWith('    ')
    && line.slice(4, 60).trim() !== '' && line.indexOf(token) >= 4 && line.indexOf(token) < 60
    && boundary(line))
}

/** A painted left-column row with the exact visible title (not the Overview). */
function titledSessionRow(frame: string, title: string): string | undefined {
  return frame.split('\n').find(line =>
    (line.startsWith('    ') || line.startsWith('>   '))
    && line.slice(0, 60).includes(title))
}

/** The nearest official Workspace folder header above one painted left row. */
function workspaceFolderOfLine(frame: string, row: string | undefined): string | undefined {
  if (row === undefined) return undefined
  const lines = frame.split('\n')
  const index = lines.indexOf(row)
  if (index < 0) return undefined
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (/^[▾▸] /u.test(lines[cursor]!.trimStart())) return lines[cursor]!.trim()
  }
  return undefined
}

function composerDraft(frame: string): string | undefined {
  const lines = frame.split('\n')
  const marker = lines.findLastIndex(line => line.trimStart().startsWith('❯'))
  if (marker < 0) return undefined
  const at = lines[marker]!.indexOf('❯')
  return lines[marker]!.slice(at + '❯'.length).trim()
}

async function waitForComposerDraft(
  client: SplitProcessClient,
  expected: string,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    const draft = composerDraft(await client.text())
    if (draft === expected) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: composer draft was ${JSON.stringify(draft)}, expected ${JSON.stringify(expected)}`)
    }
    await sleep(25)
  }
}

async function waitForComposerPrefix(
  client: SplitProcessClient,
  prefix: string,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    const draft = composerDraft(await client.text())
    if (draft?.includes(prefix) === true) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: composer draft ${JSON.stringify(draft)} never carried ${JSON.stringify(prefix)}`)
    }
    await sleep(25)
  }
}

/** Empty means the real composer marker is painted with an empty value or its `……` placeholder. */
async function waitForEmptyComposer(client: SplitProcessClient, label: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    const draft = composerDraft(await client.text())
    // `undefined` means no composer marker (overlay/transition), never empty.
    if (typeof draft === 'string' && (draft === '' || /^…{1,2}$/u.test(draft))) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no painted empty composer; draft=${JSON.stringify(draft)}`)
    }
    await sleep(25)
  }
}

function lastSurfaceStatus(client: SplitProcessClient): Record<string, any> | undefined {
  return readOfficialClientRecords(client.recordFile, client.label, { allowIncompleteTail: true })
    .filter(record => record.m4b2s === 'surface-status').at(-1)
}

function workEvents(host: SplitProcessHostHandle): WorkEvent[] {
  expect(host.workloadRoot, 'the Host has no registered workload root').toBeTypeOf('string')
  return fixtureHelpers.readC1WorkEvents(host.workloadRoot!)
}

async function waitForWorkAfter(
  host: SplitProcessHostHandle,
  afterIndex: number,
  predicate: (event: WorkEvent) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<WorkEvent> {
  const started = Date.now()
  for (;;) {
    const event = workEvents(host).slice(afterIndex).find(predicate)
    if (event !== undefined) return event
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: no fresh matching Host fixture event`)
    await sleep(25)
  }
}

function durableEvents(scene: SplitProcessScene, sessionId: string): SessionEvent[] {
  return scene.sessionEvents(sessionId) ?? []
}

/** The Session transcript view for no-write assertions: an INDEPENDENT
 *  provider/fallback auto-title may land at any time, but a USER-sourced title
 *  is a real write and must stay visible to the equality. */
function transcriptEvents(events: readonly SessionEvent[]): SessionEvent[] {
  return events.filter(event => {
    if (event.type !== 'session/title') return true
    const kind = (event.data as { source?: { kind?: string } } | undefined)?.source?.kind
    // Only the real independent auto-title kinds are metadata; user, unknown or
    // missing source facts stay in the no-write equality.
    return kind !== 'provider' && kind !== 'fallback'
  })
}

async function hostIdentity(scene: SplitProcessScene, host: SplitProcessHostHandle): Promise<Record<string, any>> {
  return (await scene.hostStatus(host)).localHost as Record<string, any>
}

async function expectHostIdentityKept(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  before: Record<string, any>,
  label: string,
): Promise<void> {
  const after = await hostIdentity(scene, host)
  expect(after.hostPid, `${label}: Host PID`).toBe(before.hostPid)
  expect(after.instanceId, `${label}: Host instance`).toBe(before.instanceId)
  expect(after.hostStarttime, `${label}: Linux Host birth`).toBe(before.hostStarttime)
  expect(after.hostKernelIdentity, `${label}: native Host birth`).toEqual(before.hostKernelIdentity)
}

async function exitClientNormally(client: SplitProcessClient, label: string, from = ''): Promise<void> {
  await client.exitGracefully(from)
  const exit = await client.close()
  expect(exit.code, `${label}: native exit code`).toBe(0)
  expect(exit.signal, `${label}: native exit signal`).toBeNull()
}

async function disposeScene(scene: SplitProcessScene, primary: unknown, label: string): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], `${label}: test failure and Scene cleanup failure`)
    }
    throw cleanupError
  }
}

function releaseFile(path: string | undefined | null, label: string): void {
  expect(path, `${label}: controlled release path`).toBeTypeOf('string')
  writeFileSync(path!, 'release', { mode: 0o600 })
}

async function openEmptySession(scene: SplitProcessScene, client: SplitProcessClient, label: string): Promise<string> {
  const before = new Set(await scene.sessionIds())
  await client.submit('/new')
  const status = await client.waitForSurfaceStatus(
    record => record.sessionOpen === true && record.transport === 'connected'
      && record.surfaceMounted === true && typeof record.openSessionId === 'string'
      && !before.has(record.openSessionId),
    `${label}: empty Session committed`,
  )
  const sessionId = String(status.openSessionId)
  await scene.waitForHostSessionHeader(sessionId, `${label}: Session header`)
  expect(durableEvents(scene, sessionId).some(event =>
    event.type === 'user/message' || event.type === 'turn/start'),
  `${label}: the supposedly empty Session has authored work`).toBe(false)
  return sessionId
}

async function openWorkspace(client: SplitProcessClient, label: string): Promise<void> {
  // The real /sessions input owns the exact draft evidence; a separate
  // clear-before-command (and a blind Ctrl+U) would duplicate it.
  await submitLine(client, '/sessions', `${label} /sessions`)
  await waitFrame(client, 'Sessions ·', `${label}: Session Workspace opened`, 30_000)
}

async function focusSearchResult(client: SplitProcessClient, sessionId: string, label: string): Promise<string> {
  await client.press('/')
  await waitFrame(client, 'Search all workspaces', `${label}: search entered`, 30_000)
  // Re-entering search preserves the previous query. Clear it through the real
  // editor before typing the new full id, or two visits append into `idid`.
  await client.press('Ctrl+U')
  await waitFrameGone(client, sessionId, `${label}: previous search query cleared`, 30_000)
  await client.type(sessionId)
  // The first Enter only focuses the first result row; it never resumes it.
  await client.press('Enter')
  const frame = await waitFramePredicate(client, value => {
    const selected = value.split('\n').find(line => line.startsWith('> '))
    return selected !== undefined && value.includes(`Search: ${sessionId}`)
      && (value.includes('Open [Enter]') || value.includes('Return [Enter]'))
  }, `${label}: result row focused`, 60_000)
  const selected = frame.split('\n').find(line => line.startsWith('> '))!
  // The actual title-first row identity, not the retired ID-first prefix. The
  // exact query above and the selected action bar make this the unique target.
  return selected.slice(2).split('  ')[0]!.trim()
}

async function leaveSearchToBrowse(client: SplitProcessClient, label: string): Promise<void> {
  // The state machine has a direct, non-Esc path: from `search-results`,
  // Backspace returns focus to the Search editor (handleResultsInput); from
  // `search`, Shift+Tab calls leaveSearch() -> focus 'list'
  // (handleSearchInput). Neither key can close the Workspace, so a late-arriving
  // forwarded Question can never steal a `/sessions` command in another seat.
  await client.press('Backspace')
  await waitFramePredicate(client,
    frame => frame.includes('Search all workspaces') && frame.includes('Results [Enter]'),
    `${label}: search editor regained focus`, 30_000)
  await client.press('Shift+Tab')
  // SB-3: the Session-row bar is the compact Close + Actions + primary shape;
  // the old Move// search hints are not painted beside the management entry.
  // The Browse root is identified by its Folder/New tree and Close verb (the
  // result list keeps Back instead).
  await waitFramePredicate(client,
    frame => (frame.includes('▾') || frame.includes('▸'))
      && frame.includes('Close [Esc]') && frame.includes('Sessions ·'),
    `${label}: Shift+Tab restored the browse list`, 30_000)
}

/** Explicit Remote New intentionally reuses an eligible quiet blank. Give the
 * first Session one completed authored turn so the next Client's `/new` must
 * publish a distinct Session instead of adopting the same blank. */
async function makeSessionNonblank(
  scene: SplitProcessScene,
  client: SplitProcessClient,
  sessionId: string,
  label: string,
): Promise<void> {
  const eventIndex = durableEvents(scene, sessionId).length
  await submitAuthoredPrompt(scene, client, sessionId, `${label}-c1-nonblank-seed`, label)
  await scene.waitForSessionEvent(sessionId, eventIndex,
    event => event.type === 'assistant/message' && JSON.stringify(event.data ?? {}).includes('nonblank seed answer'),
    `${label}: seed answer`)
  await scene.waitForSessionEvent(sessionId, eventIndex, event => event.type === 'turn/end', `${label}: seed Turn end`)
}

async function triggerQuestion(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  client: SplitProcessClient,
  sessionId: string,
  prompt: string,
  label: string,
): Promise<string> {
  const cut = await submitAuthoredPrompt(scene, client, sessionId, prompt, label)
  const call = await scene.waitForSessionEvent(sessionId, cut,
    event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
    `${label}: question tool/call`)
  const callId = String(call.data?.callId)
  expect(callId, `${label}: question call identity`).not.toBe('')
  expect(host.workloadRoot, 'the Host has no registered workload root').toBeTypeOf('string')
  await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
    event => event.kind === 'question-request' && event.sessionId === sessionId,
    `${label}: pending Host Question`)
  await waitFrame(client, '[1] Proceed', `${label}: answerable Question painted`)
  return callId
}

function expectNoInteractionSettlement(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  sessionId: string,
  workIndex: number,
  eventIndex: number,
  callId: string,
  label: string,
): void {
  expect(workEvents(host).slice(workIndex).some(event =>
    (event.kind === 'question-settled' || event.kind === 'question-failed') && event.sessionId === sessionId),
  `${label}: read-only observation settled the Host Question`).toBe(false)
  expect(durableEvents(scene, sessionId).slice(eventIndex).some(event =>
    event.type === 'turn/end' || event.type === 'approval/decided'
    || (event.type === 'tool/result' && String(event.data?.message?.toolCallId) === callId)),
  `${label}: read-only observation produced Host activity`).toBe(false)
}

async function answerQuestion(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  client: SplitProcessClient,
  sessionId: string,
  callId: string,
  workIndex: number,
  eventIndex: number,
  label: string,
): Promise<void> {
  await client.type('1')
  await waitFrame(client, 'Review your answer before submit', `${label}: answer review`, 30_000)
  await client.press('Enter')
  const settled = await waitForWorkAfter(host, workIndex,
    event => event.kind === 'question-settled' && event.sessionId === sessionId,
    `${label}: Host Question settlement`)
  expect(settled.answers?.[0]?.selected?.[0], `${label}: answer received at the Host`).toBe('Proceed')
  const result = await scene.waitForSessionEvent(sessionId, eventIndex,
    event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === callId,
    `${label}: exact Question tool result`)
  expect(result.data?.message?.isError, `${label}: answered Question failed`).not.toBe(true)
  await scene.waitForSessionEvent(sessionId, eventIndex,
    event => event.type === 'turn/end', `${label}: Question Turn end`)
  expect(workEvents(host).slice(workIndex).filter(event =>
    event.kind === 'question-settled' && event.sessionId === sessionId),
  `${label}: more than one Question settlement`).toHaveLength(1)
}

test('keeps Session Workspace read-only through activity refresh until a Session is opened', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'question' })
    const clientA = await scene.startClient({ label: 'workspace-reader-a', ...clientDirectories(scene, 'workspace-reader-a') })
    const sessionY = await openEmptySession(scene, clientA, 'A empty Session')
    await makeSessionNonblank(scene, clientA, sessionY, 'A seed')
    const clientB = await scene.startClient({ label: 'workspace-reader-b', ...clientDirectories(scene, 'workspace-reader-b') })
    const sessionX = await openEmptySession(scene, clientB, 'B own Session')
    await makeSessionNonblank(scene, clientB, sessionX, 'B seed')

    await openWorkspace(clientA, 'A opens the Session Workspace')
    await waitFramePredicate(clientA, frame => {
      const lines = frame.split('\n')
      return sessionRow(frame, sessionX) !== undefined && sessionRow(frame, sessionY) !== undefined
        && lines.some(line => line.includes('▾') || line.includes('▸'))
    }, 'the grouped official Workspace lists both Sessions')
    const focusedTitle = await focusSearchResult(clientA, sessionX, 'A selects the sibling Session in search')
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'opening the Workspace switched A').toBe(sessionY)
    const workIndex = workEvents(host).length
    const eventIndex = durableEvents(scene, sessionX).length

    // Real carrier loss while the Workspace stays open: neither the committed
    // Session nor the freshly painted cursor may be repaired by a shortcut.
    const generationBefore = lastSurfaceStatus(clientA)?.generationId
    expect(generationBefore, 'A had no connected generation before the carrier drop').toBeTypeOf('number')
    await clientA.signal('SIGUSR1')
    await clientA.waitForSurfaceStatus(record => record.transport === 'connected'
      && typeof record.generationId === 'number' && record.generationId !== generationBefore,
    'A reconnected on a new generation with the Workspace open')
    await waitFramePredicate(clientA,
      frame => frame.includes('Search all workspaces')
        && frame.includes(`> ${focusedTitle}`)
        && !frame.includes('Workspace membership unavailable'),
    'the recovered Workspace kept the focused result row and no revocation')
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'the carrier recovery switched A').toBe(sessionY)

    // The Question arrives AFTER the selection is held and the carrier is
    // recovered: this is the admission-after-selection proof, not a re-offer.
    const callId = await triggerQuestion(scene, host, clientB, sessionX,
      'workspace activity question seed', 'late Question arrival')
    await waitFramePredicate(clientA,
      frame => frame.includes(`> ${focusedTitle}`) && !frame.includes('[1] Proceed'),
      'the search selection stayed on X with no answerable modal')
    // The grouped Needs fact belongs to the browse tree: use the panel's direct
    // Backspace -> Shift+Tab state transition, prove the exact X/Y rows while
    // the Workspace remains open, then refocus the same result row.
    await leaveSearchToBrowse(clientA, 'A returns to browse for the grouped fact')
    await waitFramePredicate(clientA, frame => {
      const lines = frame.split('\n')
      return (sessionRow(frame, sessionX)?.includes('Needs attention · Question') === true
        || sessionRow(frame, sessionX)?.includes('Needs: Question') === true)
        && sessionRow(frame, sessionY) !== undefined
        && lines.some(line => line.includes('▾') || line.includes('▸'))
        && !frame.includes('[1] Proceed')
    }, 'the grouped X Needs row and independent Y row stayed painted')
    await focusSearchResult(clientA, sessionX, 'A refocuses X after the grouped fact')
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'the late arrival moved A off its Session').toBe(sessionY)
    expectNoInteractionSettlement(scene, host, sessionX, workIndex, eventIndex, callId,
      'late Question arrival while a different Session is selected')

    // Capture the actual durable and inventory boundary before either read-only
    // surface opens. `openSessionId unchanged` is currentness evidence only;
    // these cuts are the zero-write / no-extra-Session oracle.
    const readerXEvents = durableEvents(scene, sessionX)
    const readerYEvents = durableEvents(scene, sessionY)
    const readerSessionInventory = new Set(await scene.sessionIds())
    const readerGeneration = lastSurfaceStatus(clientA)?.generationId
    expect(readerGeneration, 'A had no current generation before the Reader').toBeTypeOf('number')
    const expectReadOnlyCut = async (phase: string): Promise<void> => {
      expect(transcriptEvents(durableEvents(scene, sessionX)), `${phase}: X durable log changed`)
        .toEqual(transcriptEvents(readerXEvents))
      expect(transcriptEvents(durableEvents(scene, sessionY)), `${phase}: Y durable log changed`)
        .toEqual(transcriptEvents(readerYEvents))
      expect(new Set(await scene.sessionIds()), `${phase}: Session inventory changed`).toEqual(readerSessionInventory)
      expect(lastSurfaceStatus(clientA)?.generationId, `${phase}: Client generation changed`).toBe(readerGeneration)
      expect(lastSurfaceStatus(clientA)?.openSessionId, `${phase}: current Session changed`).toBe(sessionY)
    }

    // Space pins the committed-transcript Reader to the selected row.
    await clientA.press('Space')
    await waitFrame(clientA, `Transcript · ${shortSessionId(sessionX)}`, 'pinned Reader header')
    await waitFrame(clientA, 'workspace activity question seed', 'Reader body holds X committed history')
    await waitFrame(clientA, 'Read-only', 'Reader states its read-only provenance')
    await clientA.press('Enter')
    await waitFrame(clientA, `Transcript · ${shortSessionId(sessionX)}`, 'Enter stays inert in the Reader')
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'Enter resumed a Session from the Reader').toBe(sessionY)
    expectNoInteractionSettlement(scene, host, sessionX, workIndex, eventIndex, callId, 'Enter inside the Reader')
    await expectReadOnlyCut('Reader open after inert Enter')
    await clientA.press('Space')
    await waitFrameGone(clientA, 'Transcript ·', 'Space closed the Reader back to the list')
    await expectReadOnlyCut('Reader closed')

    // F2 pins the read-only Inspector to the same typed row.
    await clientA.press('F2')
    await waitFrame(clientA, 'Session Inspector', 'pinned Inspector page')
    await waitFrame(clientA, shortSessionId(sessionX), 'Inspector names the same Session')
    for (const key of ['Enter', 'Space', 'F2'] as const) {
      await clientA.press(key)
      await waitFrame(clientA, 'Session Inspector', `${key} stays inert in the Inspector`)
    }
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'an Inspector key resumed a Session').toBe(sessionY)
    expectNoInteractionSettlement(scene, host, sessionX, workIndex, eventIndex, callId, 'keys inside the Inspector')
    await expectReadOnlyCut('Inspector open after inert keys')
    await clientA.press('Escape')
    await waitFrameGone(clientA, 'Session Inspector', 'Esc returned from the Inspector to the list')
    await expectReadOnlyCut('Inspector closed')

    // Only the committed result-row Enter opens X and admits the same Question.
    await clientA.press('Enter')
    await clientA.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === sessionX,
      'the selected Session was opened')
    await waitFrame(clientA, '[1] Proceed', 'the same Question is offered after the row open')
    expectNoInteractionSettlement(scene, host, sessionX, workIndex, eventIndex, callId,
      'committing the Workspace row')
    const hostBefore = await hostIdentity(scene, host)
    await answerQuestion(scene, host, clientA, sessionX, callId, workIndex, eventIndex,
      'answer after Session selection')
    await waitFrameGone(clientB, '[1] Proceed', 'the other Client lost the one delivery')
    await expectHostIdentityKept(scene, host, hostBefore, 'Workspace read-only observation')
    await exitClientNormally(clientA, 'workspace reader A')
    await exitClientNormally(clientB, 'workspace reader B')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'Workspace read-only observation')
  }
})

test('opens Session Workspace from an empty editor but preserves a nonempty draft', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'question' })
    const clientA = await scene.startClient({ label: 'workspace-entry-a', ...clientDirectories(scene, 'workspace-entry-a') })
    const sessionY = await openEmptySession(scene, clientA, 'A empty Session')
    await makeSessionNonblank(scene, clientA, sessionY, 'A seed')
    const clientB = await scene.startClient({ label: 'workspace-entry-b', ...clientDirectories(scene, 'workspace-entry-b') })
    const sessionX = await openEmptySession(scene, clientB, 'B own Session')
    const callId = await triggerQuestion(scene, host, clientB, sessionX,
      'workspace editor question seed', 'peer Question')

    await waitForEmptyComposer(clientA, 'A starts with a strictly empty editor draft')
    const workIndex = workEvents(host).length
    const eventIndex = durableEvents(scene, sessionX).length
    const yEventIndex = durableEvents(scene, sessionY).length

    // Two distinct real Left presses, not one combined key chunk.
    await clientA.press('Left')
    await sleep(LEFT_GESTURE_GAP_MS)
    await clientA.press('Left')
    await waitFrame(clientA, 'Sessions ·', 'two Lefts opened the Session Workspace')
    await waitFramePredicate(clientA,
      frame => sessionRow(frame, sessionX)?.includes('Needs attention') === true
        && sessionRow(frame, sessionY) !== undefined && !frame.includes('[1] Proceed'),
      'the empty-editor entry shows the sibling Needs row without a modal')
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'the Left gesture switched A').toBe(sessionY)

    await clientA.press('Escape')
    await waitFrameGone(clientA, 'Sessions ·', 'Esc restored the main editor')
    await waitForEmptyComposer(clientA, 'the main editor draft stayed empty')
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'Esc switched A away from its Session').toBe(sessionY)
    await waitFrame(clientB, '[1] Proceed', 'the peer Question survived the Workspace open and close')

    await clientA.type('keep this draft')
    await waitForComposerDraft(clientA, 'keep this draft', 'exact nonempty draft typed into the editor')
    await clientA.press('Left')
    await sleep(LEFT_GESTURE_GAP_MS)
    await clientA.press('Left')
    await waitForComposerDraft(clientA, 'keep this draft', 'two Lefts preserved the exact draft')
    expect((await clientA.text()).includes('Sessions ·'), 'a nonempty draft opened the Workspace').toBe(false)
    // Prove the editor still owns the keyboard after the refused gesture.
    await clientA.press('End')
    await clientA.type('!')
    await waitForComposerDraft(clientA, 'keep this draft!', 'the editor still accepted typed input')
    const clearedDraft = await clientA.clearComposerDraft('keep this draft!')
    expect(clearedDraft.ok, 'the caller-known draft did not clear').toBe(true)
    await waitForEmptyComposer(clientA, 'the draft was cleared in the editor, not submitted')

    // Liveness control: a fresh empty draft can still open the Workspace.
    await clientA.press('Left')
    await sleep(LEFT_GESTURE_GAP_MS)
    await clientA.press('Left')
    await waitFrame(clientA, 'Sessions ·', 'the cleared draft reopened the Workspace')
    await clientA.press('Escape')
    await waitFrameGone(clientA, 'Sessions ·', 'the reopened Workspace closed again')

    expectNoInteractionSettlement(scene, host, sessionX, workIndex, eventIndex, callId,
      'Workspace entry and draft controls')
    expect(durableEvents(scene, sessionY).slice(yEventIndex).some(event =>
      event.type === 'user/message' || event.type === 'turn/start'),
    'the draft gesture submitted a prompt').toBe(false)
    const hostBefore = await hostIdentity(scene, host)
    await answerQuestion(scene, host, clientB, sessionX, callId, workIndex, eventIndex,
      'peer answer after draft controls')
    await waitFrameGone(clientB, '[1] Proceed', 'the peer Question was withdrawn after its answer')
    expect((await clientA.text()).includes('workspace editor question seed'),
      'the other Session leaked into A\'s editor').toBe(false)
    await expectHostIdentityKept(scene, host, hostBefore, 'Workspace editor entry')
    await exitClientNormally(clientB, 'workspace entry B')
    await exitClientNormally(clientA, 'workspace entry A')
    await expectHostIdentityKept(scene, host, hostBefore, 'Workspace editor entry after exits')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'Workspace editor entry')
  }
})

test('shows a real non-current completion unread and clears it after committed navigation', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'question' })
    const clientA = await scene.startClient({ label: 'completion-unread-a', ...clientDirectories(scene, 'completion-unread-a') })
    const sessionY = await openEmptySession(scene, clientA, 'A keeps the current Session')
    await makeSessionNonblank(scene, clientA, sessionY, 'A current seed')

    const clientB = await scene.startClient({ label: 'completion-unread-b', ...clientDirectories(scene, 'completion-unread-b') })
    const sessionX = await openEmptySession(scene, clientB, 'B runs the sibling Session')
    await makeSessionNonblank(scene, clientB, sessionX, 'B sibling seed')
    await exitClientNormally(clientB, 'B sibling owner exits after a real turn')

    // A observed X running→idle with NO Browser open: this is the B2 edge.
    await openWorkspace(clientA, 'A opens the Workspace after the sibling completed')
    await waitFramePredicate(clientA, frame => {
      const row = sessionRow(frame, sessionX)
      return row !== undefined && /unread/i.test(row)
    }, 'the non-current completion is painted as unread', 60_000)

    // Passive search selection and a Browser close must leave the earned bit.
    await focusSearchResult(clientA, sessionX, 'A focuses the completed sibling without committing')
    await leaveSearchToBrowse(clientA, 'A returns to browse without committing')
    await clientA.press('Escape')
    await waitFrameGone(clientA, 'Sessions ·', 'passive Browser close')
    await openWorkspace(clientA, 'A reopens the Workspace after passive selection')
    await waitFramePredicate(clientA, frame => {
      const row = sessionRow(frame, sessionX)
      return row !== undefined && /unread/i.test(row)
    }, 'passive selection and close did not clear unread', 60_000)

    // Committing X as current clears its Client-local reminder.
    await focusSearchResult(clientA, sessionX, 'A selects the completed sibling')
    await clientA.press('Enter')
    await clientA.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === sessionX,
      'A committed the completed sibling',
    )
    await openWorkspace(clientA, 'A reopens the Workspace after the committed switch')
    await waitFramePredicate(clientA, frame => {
      const row = sessionRow(frame, sessionX)
      return row !== undefined && !/unread/i.test(row)
    }, 'the committed current Session no longer paints an unread reminder', 60_000)
    await clientA.press('Escape')
    await waitFrameGone(clientA, 'Sessions ·', 'the reopened Workspace closed before exit')

    await exitClientNormally(clientA, 'completion-unread A')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'non-current completion unread')
  }
})

test('paints a real running subagent as a parent Working count without a child row', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'child', holdChild: true })
    const client = await scene.startClient({ label: 'child-count', ...clientDirectories(scene, 'child-count'), readAuthorityProof: true })
    const parent = await openEmptySession(scene, client, 'parent delegates real work')
    const parentCut = durableEvents(scene, parent).length
    await submitAuthoredPrompt(scene, client, parent, 'parent delegates', 'F1 parent prompt')
    await scene.waitForSessionEvent(parent, parentCut,
      event => event.type === 'turn/end', 'the delegating parent is idle while its child runs', 20_000)
    const started = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'subagent-start', 'official subagent start')
    const childId = String(started.childId)
    expect(childId).not.toBe(parent)
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'child-stream-held' && event.sessionId === childId,
      'official child stream is running')

    // Authoritative Host fact at the held-child cut: the parent is idle while
    // the real child remains running. A turn/end marker alone is insufficient.
    const probe = await client.readAuthority({ op: 'read' })
    const probed = await client.waitForRecord(record => record.m4b2s === 'qualification'
      && record.op === 'read-authority-proof' && record.nonce === probe.nonce && record.phase === 'facts',
    'official parent idle fact while the child is held')
    const parentFact = (probed.facts ?? []).find((fact: WorkEvent) => fact?.sessionId === parent)
    expect(parentFact?.running, 'the real parent Activity fact is idle').toBe(false)

    await openWorkspace(client, 'parent opens Workspace while its real child runs')
    const childShort = shortSessionId(childId)
    const hasChildTopRow = (frame: string): boolean => frame.split('\n').some(line =>
      line.startsWith('    ') && line.slice(4, 60).includes(childShort))
    await waitFramePredicate(client, frame => {
      // The parent is the current selected titled row; its short id can sit in
      // the adjacent New-row preview. The painted outcome is the selected row's
      // real Working child count, with no child top-level row.
      const row = frame.split('\n').find(line => line.startsWith('>   ')
        && /Working/.test(line) && /child/u.test(line))
      return row !== undefined && !hasChildTopRow(frame)
    }, 'parent carries a real running-child count and no child top-level row', 60_000)

    await client.press('Escape')
    await waitFrameGone(client, 'Sessions ·', 'Workspace closed before Child release')
    releaseFile(host.childReleasePath, 'F1 Child release')
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'subagent-end' && event.childId === childId,
      'official subagent end')
    await openWorkspace(client, 'parent reopens Workspace after the real child ended')
    await waitFramePredicate(client, frame => {
      const row = frame.split('\n').find(line => line.startsWith('>   '))
      return row !== undefined && !/Working/.test(row) && !/child/u.test(row)
        && !hasChildTopRow(frame)
    }, 'the parent child count is withdrawn with the real child', 60_000)
    await client.press('Escape')
    await waitFrameGone(client, 'Sessions ·', 'Workspace closed after withdrawal')
    await exitClientNormally(client, 'child-count parent')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'real running child count')
  }
})

test('renames a non-current sibling through the real Actions page and reads the durable title across Clients', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'question' })
    const clientA = await scene.startClient({ label: 'workspace-rename-a', ...clientDirectories(scene, 'workspace-rename-a') })
    const sessionY = await openEmptySession(scene, clientA, 'rename A own Session')
    await makeSessionNonblank(scene, clientA, sessionY, 'rename A seed')
    const clientB = await scene.startClient({ label: 'workspace-rename-b', ...clientDirectories(scene, 'workspace-rename-b') })
    const sessionX = await openEmptySession(scene, clientB, 'rename B sibling Session')
    await makeSessionNonblank(scene, clientB, sessionX, 'rename B seed')
    const durableXBefore = durableEvents(scene, sessionX)
    const durableYBefore = durableEvents(scene, sessionY)
    const inventoryBefore = new Set(await scene.sessionIds())
    const hostBefore = await hostIdentity(scene, host)

    // A opens the real PiTUI Workspace, selects B's non-current Session and
    // enters the same-layer Actions page. Copy, Archive, Pin and then Rename
    // is the accepted relative order; the selected target is still B's.
    await openWorkspace(clientA, 'A opens the Workspace to rename the sibling')
    const siblingTitle = await focusSearchResult(clientA, sessionX, 'A selects the sibling to rename')
    // The rename admission's exact-title authority is the selected Session's
    // Inspector snapshot. Open the read-only Inspector and wait for BOTH its
    // positive exact identity and its valid selected title fact, not merely the
    // disappearance of a loading notice.
    await clientA.press('F2')
    await waitFrame(clientA, 'Session Inspector', 'the read-only Inspector opens', 30_000)
    await waitFrame(clientA, shortSessionId(sessionX), 'the Inspector targets the selected sibling', 30_000)
    await waitFrame(clientA, siblingTitle, 'the Inspector carries the exact title fact', 60_000)
    await waitFrameGone(clientA, 'Loading statistics…', 'the Inspector exact details are ready', 60_000)
    await waitFrameGone(clientA, 'Refreshing', 'the Inspector details are not refreshing', 60_000)
    await clientA.press('Escape')
    await waitFrameGone(clientA, 'Session Inspector', 'the Inspector closes back to the result', 30_000)
    await clientA.press('F3')
    await waitFrame(clientA, 'Session Actions', 'A rename Actions page', 30_000)
    await waitFrame(clientA, 'Rename session [R]', 'the Rename verb is painted', 30_000)
    await clientA.press('Down')
    await clientA.press('Down')
    await clientA.press('Down')
    await clientA.press('Enter')
    await waitFrame(clientA, 'Rename session', 'the same-lease Rename editor opens', 30_000)
    // The editor holds the exact selected title this test already proved. Delete
    // the caller-known title once; the editor row must change before the new
    // title is typed. No blind Ctrl+U.
    await clientA.press('End')
    await clientA.press(...Array.from({ length: Array.from(siblingTitle).length }, () => 'Backspace'))
    await waitFramePredicate(clientA, frame => {
      const row = frame.split('\n').find(line => line.includes('Title:'))
      return row !== undefined && !row.includes(siblingTitle)
    }, 'the prefilled exact title is cleared', 30_000)
    await clientA.type('renamed sibling')
    await waitFrame(clientA, 'Title: renamed sibling', 'the raw selected title is edited in place', 30_000)
    await clientA.press('Enter')
    await waitFrame(clientA, 'Session renamed', 'the Host accepted the selected title', 60_000)
    await waitFrame(clientA, 'renamed sibling', 'the accepted authoritative title reaches A', 60_000)
    // The Host can append an independent provider/fallback auto-title around
    // the same turn. The selected rename is the exact USER-sourced title event,
    // not merely the next session/title of any source.
    const isUserTitleEvent = (event: SessionEvent): boolean => event.type === 'session/title'
      && (event.data as { source?: { kind?: string } } | undefined)?.source?.kind === 'user'
    await scene.waitForSessionEvent(sessionX, durableXBefore.length,
      event => isUserTitleEvent(event)
        && (event.data as { title?: string } | undefined)?.title === 'renamed sibling',
      'the durable selected title event', 60_000)

    // The durable write belongs to X only. A keeps its own current Session and
    // B keeps its current Session; neither client was switched by the rename.
    const titleEvents = durableEvents(scene, sessionX).filter(isUserTitleEvent)
    expect(titleEvents.length - durableXBefore.filter(isUserTitleEvent).length,
      'the selected rename appended exactly one durable user title event').toBe(1)
    expect((titleEvents.at(-1)?.data as { title?: string } | undefined)?.title).toBe('renamed sibling')
    expect(transcriptEvents(durableEvents(scene, sessionY)), 'the sibling rename mutated A history')
      .toEqual(transcriptEvents(durableYBefore))
    expect(new Set(await scene.sessionIds()), 'the sibling rename created or removed a Session').toEqual(inventoryBefore)
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'the sibling rename switched A').toBe(sessionY)
    expect(lastSurfaceStatus(clientB)?.openSessionId, 'the sibling rename switched B').toBe(sessionX)
    await expectHostIdentityKept(scene, host, hostBefore, 'sibling rename')

    // B independently reads the durable title from the same Host after opening
    // its own Workspace; this is the cross-Client readback, not A's local ACK.
    await openWorkspace(clientB, 'B opens its own Workspace after the sibling rename')
    const title = await focusSearchResult(clientB, sessionX, 'B selects its renamed Session')
    expect(title).toContain('renamed sibling')

    for (let step = 0; step < 3 && (await clientA.text()).includes('Sessions ·'); step += 1) {
      await clientA.press('Escape')
      await sleep(250)
    }
    await waitFrameGone(clientA, 'Sessions ·', 'A closes the Workspace before exit')
    await exitClientNormally(clientA, 'workspace rename A')
    for (let step = 0; step < 3 && (await clientB.text()).includes('Sessions ·'); step += 1) {
      await clientB.press('Escape')
      await sleep(250)
    }
    await waitFrameGone(clientB, 'Sessions ·', 'B closes the Workspace before exit')
    await exitClientNormally(clientB, 'workspace rename B')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'Workspace rename')
  }
})

test('pins a sibling through the real Actions page, reads it back across Clients and a Host restart, and archive removes it', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    let host = await scene.startHost({ scenario: 'question' })
    const clientA = await scene.startClient({ label: 'workspace-pin-a', ...clientDirectories(scene, 'workspace-pin-a') })
    const sessionY = await openEmptySession(scene, clientA, 'pin A own Session')
    await makeSessionNonblank(scene, clientA, sessionY, 'pin A seed')
    const clientB = await scene.startClient({ label: 'workspace-pin-b', ...clientDirectories(scene, 'workspace-pin-b') })
    const sessionX = await openEmptySession(scene, clientB, 'pin B sibling Session')
    await makeSessionNonblank(scene, clientB, sessionX, 'pin B seed')
    const durableYBefore = durableEvents(scene, sessionY)
    const durableXBefore = durableEvents(scene, sessionX)
    const inventoryBefore = new Set(await scene.sessionIds())
    const hostBefore = await hostIdentity(scene, host)

    // A pins the sibling X from the REAL Browser Actions page (Copy -> Archive
    // -> Pin is the frozen order; two Downs reach the explicit verb).
    await openWorkspace(clientA, 'A opens the Workspace to pin the sibling')
    await focusSearchResult(clientA, sessionX, 'A selects the sibling to pin')
    await clientA.press('F3')
    await waitFrame(clientA, 'Session Actions', 'A pin Actions page', 30_000)
    const pinRow = await waitFramePredicate(clientA, frame => frame.includes('Pin session [P]'),
      'the Pin verb is painted', 30_000)
    expect(pinRow).toContain('Pin session [P]')
    expect(pinRow).not.toContain('Unpin session [P]')
    await clientA.press('Down')
    await clientA.press('Down')
    await clientA.press('Enter')
    const pinnedFrame = await waitFrame(clientA, 'Session pinned', 'the Host pin ACK reached A', 60_000)
    // The ACK is not the only fact: the SAME accepted root follow paints the row
    // with its atomic chip in the already-open Browser.
    await waitFramePredicate(clientA, frame => frame.includes('[pinned]') && frame.includes(shortSessionId(sessionX)),
      'A paints the accepted pinned row without reopening the Browser', 60_000)
    expect(pinnedFrame).toContain('Sessions ·')
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'pin switched A').toBe(sessionY)
    expect(lastSurfaceStatus(clientB)?.openSessionId, 'pin switched B or stopped it').toBe(sessionX)
    expect(transcriptEvents(durableEvents(scene, sessionY)), 'A pin mutated A history')
      .toEqual(transcriptEvents(durableYBefore))
    expect(transcriptEvents(durableEvents(scene, sessionX)), 'A pin mutated B history')
      .toEqual(transcriptEvents(durableXBefore))
    expect(new Set(await scene.sessionIds()), 'pin created or removed a Session').toEqual(inventoryBefore)
    await expectHostIdentityKept(scene, host, hostBefore, 'sibling pin')

    // B independently opens its own Browser and reads the Host-owned pin back.
    await openWorkspace(clientB, 'B opens its own Workspace after the sibling pin')
    await focusSearchResult(clientB, sessionX, 'B selects its own pinned Session')
    await waitFramePredicate(clientB, frame => frame.includes('[pinned]') && frame.includes(shortSessionId(sessionX)),
      'B independently reads the Host-owned pinned fact', 60_000)
    expect(lastSurfaceStatus(clientB)?.openSessionId, 'B read-only observation switched its Session').toBe(sessionX)

    // B unpins the SAME Session from its own explicit Actions page.
    await clientB.press('F3')
    await waitFrame(clientB, 'Session Actions', 'B pin Actions page', 30_000)
    await waitFrame(clientB, 'Unpin session [P]', 'B is offered exactly Unpin', 30_000)
    await clientB.press('Down')
    await clientB.press('Down')
    await clientB.press('Enter')
    await waitFrame(clientB, 'Session unpinned', 'the Host unpin ACK reached B', 60_000)
    // A observes the SAME accepted root follow without closing/reopening.
    await waitFramePredicate(clientA, frame => frame.includes(shortSessionId(sessionX))
      && !frame.includes('[pinned]'),
    'A observes B\'s unpin readback without reopening', 60_000)

    // A re-pins the sibling; the fact must survive a real Host process restart
    // on the SAME HOME and be read by a FRESH Client, not a cached Browser.
    await clientA.press('F3')
    await waitFrame(clientA, 'Session Actions', 'A reopens the pin Actions page', 30_000)
    await clientA.press('Down')
    await clientA.press('Down')
    await clientA.press('Enter')
    await waitFrame(clientA, 'Session pinned', 'the durable re-pin ACK', 60_000)
    await waitFramePredicate(clientA, frame => frame.includes('[pinned]') && frame.includes(shortSessionId(sessionX)),
      'A paints the re-pinned row', 60_000)
    const hostBeforeRestart = await hostIdentity(scene, host)

    for (let step = 0; step < 3 && (await clientA.text()).includes('Sessions ·'); step += 1) {
      await clientA.press('Escape')
      await sleep(250)
    }
    await waitFrameGone(clientA, 'Sessions ·', 'A closes the Workspace before the restart')
    await exitClientNormally(clientA, 'workspace pin A')
    for (let step = 0; step < 3 && (await clientB.text()).includes('Sessions ·'); step += 1) {
      await clientB.press('Escape')
      await sleep(250)
    }
    await waitFrameGone(clientB, 'Sessions ·', 'B closes the Workspace before the restart')
    await exitClientNormally(clientB, 'workspace pin B')
    await scene.stopHost(host)
    host = await scene.startHost({ scenario: 'question' })
    const hostAfterRestart = await hostIdentity(scene, host)
    expect(hostAfterRestart.instanceId, 'the restart reused the Host instance').not.toBe(hostBeforeRestart.instanceId)

    const clientC = await scene.startClient({ label: 'workspace-pin-c', ...clientDirectories(scene, 'workspace-pin-c') })
    const sessionC = await openEmptySession(scene, clientC, 'pin C fresh Client Session')
    const inventoryAfterRestart = new Set(await scene.sessionIds())
    await openWorkspace(clientC, 'the fresh Client opens the Workspace after the restart')
    await waitFramePredicate(clientC, frame => {
      const lines = frame.split('\n')
      // Tie the pinned row to the exact B seed fact and the unpinned sibling
      // to the exact A seed fact. A broad `[pinned]` marker plus the shared
      // fallback title could pass on an unrelated row.
      const pinned = lines.findIndex(line => line.includes('pin B seed-c1-nonblank-seed')
        && line.includes('[pinned]'))
      const unpinnedSibling = lines.findIndex(line => line.includes('pin A seed-c1-nonblank-seed')
        && !line.includes('[pinned]'))
      return pinned >= 0 && unpinnedSibling >= 0 && pinned < unpinnedSibling
    }, 'the fresh Client reads the durable pinned row leading its group', 60_000)

    // Archive removes the pin and Unarchive never restores it, all through the
    // SAME real Browser on the fresh Client.
    await focusSearchResult(clientC, sessionX, 'C selects the pinned sibling to archive')
    await clientC.press('F3')
    await waitFrame(clientC, 'Session Actions', 'C opens the pinned Actions page', 30_000)
    await clientC.press('Down')
    await clientC.press('Enter')
    await waitFrame(clientC, 'Session archived', 'the Host archive removes the pin durably', 60_000)
    const hidden = await clientC.text()
    expect(sessionRow(hidden, sessionX), 'the archived sibling stayed visible under Hide').toBeUndefined()
    await clientC.press('F4')
    await waitFrame(clientC, 'View Options', 'C opens the archived-only View', 30_000)
    // The View Options page is Group → Sort → Archived; End addresses the
    // last typed option, Archived · Only, without assuming a row count.
    await clientC.press('End')
    await clientC.press('Enter')
    await waitFramePredicate(clientC, frame => frame.includes('Archived only') && frame.includes('Archived ·'),
      'Only paints the archived sibling', 60_000)
    expect(await clientC.text()).toContain('Unarchive [Enter]')
    await clientC.press('Enter')
    await waitFrame(clientC, 'Session unarchived', 'the real Unarchive succeeds', 60_000)
    // Return to the default Hide filter; B is now visible again but carries no
    // pin marker, proving Unarchive never repins.
    await clientC.press('F4')
    await waitFrame(clientC, 'View Options', 'C reopens View to restore Hide', 30_000)
    // Archived · Hide is the sixth typed option after Group (3) and Sort (2).
    await clientC.press('Home')
    for (let step = 0; step < 5; step += 1) await clientC.press('Down')
    await clientC.press('Enter')
    await waitFramePredicate(clientC, frame => frame.includes('pin B seed-c1-nonblank-seed')
      && !frame.includes('[pinned]'),
    'Unarchive restores the row without restoring the archived pin', 60_000)
    expect(transcriptEvents(durableEvents(scene, sessionX)), 'archive/unarchive + pin rounds mutated B history')
      .toEqual(transcriptEvents(durableXBefore))
    expect(transcriptEvents(durableEvents(scene, sessionY)), 'the whole pin round trip mutated A history')
      .toEqual(transcriptEvents(durableYBefore))
    expect(new Set(await scene.sessionIds()), 'the pin round trip created/removed a Session').toEqual(inventoryAfterRestart)
    expect(lastSurfaceStatus(clientC)?.openSessionId, 'the pin round trip switched the fresh Client').toBe(sessionC)

    for (let step = 0; step < 3 && (await clientC.text()).includes('Sessions ·'); step += 1) {
      await clientC.press('Escape')
      await sleep(250)
    }
    await waitFrameGone(clientC, 'Sessions ·', 'C closes the Workspace before exit')
    await exitClientNormally(clientC, 'workspace pin C')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'Workspace pin')
  }
})

test('an external archive publishes the ordinary clear for a current draft and keeps the PiTUI draft', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'question' })
    const clientA = await scene.startClient({ label: 'workspace-external-a', ...clientDirectories(scene, 'workspace-external-a') })
    const sessionY = await openEmptySession(scene, clientA, 'external archive A Session')
    await makeSessionNonblank(scene, clientA, sessionY, 'external archive A seed')
    const clientB = await scene.startClient({ label: 'workspace-external-b', ...clientDirectories(scene, 'workspace-external-b') })
    const sessionX = await openEmptySession(scene, clientB, 'external archive B Session')
    await makeSessionNonblank(scene, clientB, sessionX, 'external archive B seed')

    await clientA.type('keep this draft through the external archive')
    await waitForComposerPrefix(clientA, 'keep this draft', 'A holds a real draft')
    // The pre-archive durable cut. `makeSessionNonblank` may seed more than one
    // durable user row; the contract here is that the archive + ordinary clear
    // submit NOTHING new, so compare the post-clear log against this cut.
    const archiveCut = durableEvents(scene, sessionY).length
    await openWorkspace(clientB, 'B opens the Workspace to archive A\'s Session')
    await focusSearchResult(clientB, sessionY, 'B selects A\'s Session')
    await clientB.press('F3')
    await waitFrame(clientB, 'Session Actions', 'B Actions page', 30_000)
    await clientB.press('Down')
    await clientB.press('Enter')
    await waitFrame(clientB, 'Session archived', 'B archives A\'s current Session', 60_000)

    // The ordinary Remote clear publishes none immediately for A's archived
    // current Session. It does not wait for the PiTUI main draft, and the
    // draft stays editable in the sessionless composer; no restricted
    // owner/hold is retained and nothing is auto-submitted to A.
    await clientA.waitForSurfaceStatus(record => record.sessionOpen === false,
      'A publishes the ordinary sessionless clear', 60_000)
    expect((await clientA.text()).includes('keep this draft'),
      'the PiTUI main draft stays editable in sessionless state').toBe(true)
    expect(lastSurfaceStatus(clientA)?.openSessionId,
      'the archived current owner is no longer retained').toBeUndefined()
    expect(durableEvents(scene, sessionY).slice(archiveCut).filter(event => event.type === 'user/message'),
      'the external archive and ordinary clear submitted no draft message').toHaveLength(0)
    const clearCut = durableEvents(scene, sessionY).length
    const clearedDraft = await clientA.clearComposerDraft('keep this draft through the external archive')
    expect(clearedDraft.ok, 'the caller-known sessionless draft did not clear').toBe(true)
    expect(durableEvents(scene, sessionY).slice(clearCut).some(event => event.type === 'user/message'),
      'clearing the sessionless draft writes nothing to the archived Session').toBe(false)
    await clientB.press('Backspace')
    await waitFrame(clientB, 'Search all workspaces', 'B returns to the search editor', 30_000)
    await clientB.press('Shift+Tab')
    await waitFrameGone(clientB, 'Search all workspaces', 'B returns to browse', 30_000)
    for (let step = 0; step < 3 && (await clientB.text()).includes('Sessions ·'); step += 1) {
      await clientB.press('Escape')
      await sleep(250)
    }
    await waitFrameGone(clientB, 'Sessions ·', 'B closes the Workspace before exit', 30_000)
    await exitClientNormally(clientA, 'external archive A')
    await exitClientNormally(clientB, 'external archive B')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'Workspace external archive')
  }
})

test('an active sibling offers the explicit Stop and archive confirmation in the real UI', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'question' })
    const clientA = await scene.startClient({ label: 'workspace-active-a', ...clientDirectories(scene, 'workspace-active-a') })
    const sessionY = await openEmptySession(scene, clientA, 'active archive A Session')
    await makeSessionNonblank(scene, clientA, sessionY, 'active archive A seed')
    const clientB = await scene.startClient({ label: 'workspace-active-b', ...clientDirectories(scene, 'workspace-active-b') })
    const sessionX = await openEmptySession(scene, clientB, 'active archive B Session')
    await makeSessionNonblank(scene, clientB, sessionX, 'active archive B seed')
    await triggerQuestion(scene, host, clientB, sessionX,
      'active archive question seed', 'active archive pending Question')

    await openWorkspace(clientA, 'A opens the Workspace to archive the active sibling')
    await focusSearchResult(clientA, sessionX, 'A selects the active sibling')
    await clientA.press('F3')
    await waitFrame(clientA, 'Session Actions', 'A Actions page', 30_000)
    await clientA.press('Down')
    await clientA.press('Enter')
    const confirm = await waitFrame(clientA, 'Stop and archive?', 'the Host active refusal offers the explicit confirmation', 60_000)
    expect(confirm).toContain('Cancel')
    expect(confirm).toContain('Stop & Archive')
    expect(confirm).toContain('Work will be requested to stop')
    expect(confirm).toContain('Session history will be retained')
    expect(confirm).toMatch(/Running turn|Queued|active work/u)
    // Cancel is the default and dispatches NOTHING: no archive was written and
    // the active Question kept its real lifetime. The Archive row stays
    // selected on the SAME Actions page, so the explicit confirmation is
    // re-dispatched immediately (no window for a different local seat to land).
    const cancelCut = durableEvents(scene, sessionX).length
    const settledBefore = workEvents(host).filter(event =>
      event.kind === 'question-settled' && event.sessionId === sessionX).length
    await clientA.press('Escape')
    await waitFrame(clientA, 'Session Actions', 'Cancel returns to the Actions page')
    expect(durableEvents(scene, sessionX).slice(cancelCut).some(event =>
      event.type === 'approval/decided' || event.type === 'turn/end'),
    'Cancel settled no Host work').toBe(false)
    expect(workEvents(host).filter(event =>
      event.kind === 'question-settled' && event.sessionId === sessionX)).toHaveLength(settledBefore)
    await clientA.press('Enter')
    await waitFrame(clientA, 'Stop and archive?', 'the explicit confirmation is offered again')
    // Down selects the explicit stop.
    await clientA.press('Down')
    await clientA.press('Enter')
    await waitFrame(clientA, 'Archived · Stop requested', 'the explicit stop-and-archive request was accepted', 60_000)
    await waitFrameGone(clientB, '[1] Proceed', 'the stopped child Question left the other Client', 60_000)

    for (let step = 0; step < 3 && (await clientA.text()).includes('Sessions ·'); step += 1) {
      await clientA.press('Escape')
      await sleep(250)
    }
    await waitFrameGone(clientA, 'Sessions ·', 'A closes the Workspace before exit', 30_000)
    await exitClientNormally(clientA, 'active archive A')
    await sleep(500)
    await clientB.press('Escape')
    await clientB.exitGracefully()
    const exitB = await clientB.close()
    expect(exitB.code, 'active archive B: native exit code').toBe(0)
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'Workspace active archive')
  }
})

test('an archived sibling stays archived and read-only after a real Host restart', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let clientA: SplitProcessClient | undefined
  let clientB: SplitProcessClient | undefined
  try {
    let host = await scene.startHost({ scenario: 'question' })
    clientA = await scene.startClient({ label: 'workspace-restart-a', ...clientDirectories(scene, 'workspace-restart-a') })
    const sessionY = await openEmptySession(scene, clientA, 'restart A own Session')
    await makeSessionNonblank(scene, clientA, sessionY, 'restart A seed')
    clientB = await scene.startClient({ label: 'workspace-restart-b', ...clientDirectories(scene, 'workspace-restart-b') })
    const sessionX = await openEmptySession(scene, clientB, 'restart B sibling Session')
    await makeSessionNonblank(scene, clientB, sessionX, 'restart B seed')
    await scene.waitForSessionEvent(sessionX, 0, event => event.type === 'session/title',
      'restart B first-prompt title settled')

    await openWorkspace(clientA, 'A opens the Workspace to archive the sibling')
    const searchRowTitle = await focusSearchResult(clientA, sessionX, 'A selects the sibling')
    const archivedCut = durableEvents(scene, sessionX)
    await clientA.press('F3')
    await waitFrame(clientA, 'Session Actions', 'A Actions page')
    await clientA.press('Down')
    await clientA.press('Enter')
    await waitFrame(clientA, 'Session archived', 'the Host durably archived the sibling')
    // Hide must exclude the EXACT title-first target row, not merely its
    // archived marker. The settled no-result line proves the post-archive
    // search refresh landed, so a loading frame cannot pass this negative.
    const hiddenAfterArchive = await waitFramePredicate(clientA, frame => {
      const selected = frame.split('\n').find(line => line.startsWith('> '))
      return frame.includes(`Search: ${sessionX}`)
        && (frame.includes('No metadata matches') || frame.includes('No matching sessions'))
        && (selected === undefined || !selected.includes(searchRowTitle))
        && !frame.includes('Archived ·')
    }, 'the archived target row is absent under Hide', 60_000)
    expect(hiddenAfterArchive, 'the archived row still offers Unarchive under Hide').not.toContain('Unarchive [Enter]')

    // Warm unarchive: the real Only view offers Unarchive (never Open), the
    // accepted unarchive restores the row with its original history, and the
    // default Hide view returns without a pin. B is not restarted here.
    await clientA.press('F4')
    await waitFrame(clientA, 'View Options', 'the real View page is open')
    await clientA.press('End')
    await clientA.press('Enter')
    const onlyAfterArchive = await waitFramePredicate(clientA, frame => {
      const selected = frame.split('\n').find(line => line.startsWith('> '))
      return frame.includes(`Search: ${sessionX}`) && selected !== undefined
        && selected.includes('Archived ·') && frame.includes('Unarchive [Enter]')
    }, 'Only paints the exact archived Session row', 60_000)
    expect(onlyAfterArchive).toContain(`${shortSessionId(sessionX)} · `)
    await clientA.press('Enter')
    await waitFrame(clientA, 'Session unarchived', 'the real Unarchive succeeds')
    expect(durableEvents(scene, sessionX), 'the warm archive/unarchive mutated Session history').toEqual(archivedCut)
    await clientA.press('F4')
    await waitFrame(clientA, 'View Options', 'A restores the default Hide filter')
    await clientA.press('Home')
    for (let step = 0; step < 5; step += 1) await clientA.press('Down')
    await clientA.press('Enter')
    await waitFramePredicate(clientA, frame => {
      const selected = frame.split('\n').find(line => line.startsWith('> '))
      return frame.includes(`Search: ${sessionX}`) && selected !== undefined
        && !selected.includes('Archived ·')
        && (frame.includes('Open [Enter]') || frame.includes('Return [Enter]'))
        && frame.includes(`${shortSessionId(sessionX)} · `) && !frame.includes('[pinned]')
    }, 'the real unarchived row returns under Hide without a pin', 60_000)
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'the warm archive round switched A').toBe(sessionY)
    expect(clientB.closed, 'the warm archive round restarted or stopped B').toBe(false)

    // Re-archive through the SAME real Browser; the durable history still does
    // not move, and the later cold restart reads this second archive. The Hide
    // restore leaves focus on the results list, so return to Browse first and
    // let the helper clear its preserved query from the real search editor.
    await leaveSearchToBrowse(clientA, 'A returns to Browse before the second archive')
    await focusSearchResult(clientA, sessionX, 'A selects the sibling to archive again')
    await clientA.press('F3')
    await waitFrame(clientA, 'Session Actions', 'A Actions page before the second archive')
    await clientA.press('Down')
    await clientA.press('Enter')
    await waitFrame(clientA, 'Session archived', 'the Host durably re-archived the sibling')
    expect(durableEvents(scene, sessionX), 'the re-archive mutated Session history').toEqual(archivedCut)

    const hostBeforeRestart = await hostIdentity(scene, host)

    // Leave both Clients and restart the real Host process on the SAME
    // DSH_HOME: the archive fact is Host-owned, so a fresh Client must read it.
    for (let step = 0; step < 3 && (await clientA.text()).includes('Sessions ·'); step += 1) {
      await clientA.press('Escape')
      await sleep(250)
    }
    await waitFrameGone(clientA, 'Sessions ·', 'A closes the Workspace')
    await exitClientNormally(clientA, 'restart A')
    clientA = undefined
    await exitClientNormally(clientB, 'restart B')
    clientB = undefined
    await scene.stopHost(host)
    host = await scene.startHost({ scenario: 'question' })
    const hostAfterRestart = await hostIdentity(scene, host)
    expect(hostAfterRestart.instanceId, 'the restart reused the Host instance').not.toBe(hostBeforeRestart.instanceId)

    const clientC = await scene.startClient({ label: 'workspace-restart-c', ...clientDirectories(scene, 'workspace-restart-c') })
    clientA = clientC
    await openEmptySession(scene, clientC, 'restart C own Session')
    await openWorkspace(clientC, 'the fresh Client opens the Workspace after the restart')
    await waitFramePredicate(clientC, frame => frame.includes('Sessions ·') && frame.includes('▾'),
      'the fresh Client reads the restored membership', 60_000)
    const hidden = await clientC.text()
    expect(sessionRow(hidden, sessionX), 'the archived sibling is still hidden under Hide').toBeUndefined()
    expect(titledSessionRow(hidden, 'restart B seed'),
      'the archived target title row is visible under Hide').toBeUndefined()
    expect(hidden, 'the archived row is visible under Hide').not.toContain('Archived ·')
    await clientC.press('F4')
    await waitFrame(clientC, 'View Options', 'the fresh Client opens View')
    await clientC.press('End')
    await clientC.press('Enter')
    const only = await waitFramePredicate(clientC, frame =>
      frame.includes('Archived only')
        && titledSessionRow(frame, 'restart B seed')?.includes('Archived ·') === true,
    'the archived sibling is still listed under Only after the restart', 60_000)
    expect(only).toContain('Archived ·')
    await clientC.press('End')
    const selectedArchived = await waitFramePredicate(clientC, frame => {
      const selected = frame.split('\n').find(line => line.startsWith('> '))
      return selected !== undefined && selected.includes('Archived ·') && frame.includes('Unarchive [Enter]')
    }, 'the archived row is the painted recovery selection', 30_000)
    expect(selectedArchived, 'the archived row was offered as Open/Return')
      .not.toMatch(/\b(?:Open|Return) \[Enter\]/u)
    expect(durableEvents(scene, sessionX), 'archive read-back never mutates Session history').toEqual(archivedCut)
    for (let step = 0; step < 3 && (await clientC.text()).includes('Sessions ·'); step += 1) {
      await clientC.press('Escape')
      await sleep(250)
    }
    await waitFrameGone(clientC, 'Sessions ·', 'C closes the Workspace before exit', 30_000)
    await exitClientNormally(clientC, 'restart C')
    clientA = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'Workspace durable archive restart')
  }
})

test('forks a completed non-current Session with an official titled collision and explicitly opens the child', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'question' })
    const dirsA = clientDirectories(scene, 'workspace-fork-a')
    const clientA = await scene.startClient({ label: 'workspace-fork-a', ...dirsA })
    const sessionY = await openEmptySession(scene, clientA, 'fork A own Session')
    await makeSessionNonblank(scene, clientA, sessionY, 'fork A seed')
    // A's own current title is the REAL listed collision. It must make the
    // official source-title increment skip the already-used number.
    await clientA.submit('/title Topic (2)')
    await scene.waitForSessionEvent(sessionY, 0,
      event => event.type === 'session/title'
        && (event.data as { title?: string } | undefined)?.title === 'Topic (2)',
      'A durable collision title Topic (2)', 60_000)

    const dirsB = clientDirectories(scene, 'workspace-fork-b')
    const clientB = await scene.startClient({ label: 'workspace-fork-b', ...dirsB })
    const sessionX = await openEmptySession(scene, clientB, 'fork B source Session')
    await makeSessionNonblank(scene, clientB, sessionX, 'fork B seed')
    await clientB.submit('/title Topic (1)')
    await scene.waitForSessionEvent(sessionX, 0,
      event => event.type === 'session/title'
        && (event.data as { title?: string } | undefined)?.title === 'Topic (1)',
      'B durable source title Topic (1)', 60_000)

    const durableXBefore = durableEvents(scene, sessionX)
    const inventoryBefore = new Set(await scene.sessionIds())
    const hostBefore = await hostIdentity(scene, host)

    await openWorkspace(clientA, 'A opens the Workspace to fork the completed non-current source')
    // The Browse frame lists A's own Topic (2) as the real collision corpus.
    await waitFrame(clientA, 'Topic (2)', 'A paints its own listed collision title before Fork', 60_000)
    const focusedSource = await focusSearchResult(clientA, sessionX, 'A selects B as the non-current source')
    expect(focusedSource, 'A paints the source durable title before Fork').toContain('Topic (1)')
    await waitFrame(clientA, 'Topic (1)', 'the listed source title is painted before Fork', 60_000)
    const durableYBefore = durableEvents(scene, sessionY)
    await clientA.press('F3')
    await waitFrame(clientA, 'Session Actions', 'A Fork Actions page', 30_000)
    await waitFrame(clientA, 'Fork session [F]', 'the Fork verb is painted', 30_000)
    // Walk the painted highlight to Fork; each move waits for the real repaint.
    for (let step = 0; step < 8; step += 1) {
      const frame = await clientA.text()
      const selected = frame.split('\n').find(line => line.startsWith('> '))
      if (selected?.includes('Fork session')) break
      const before = selected
      await clientA.press('Down')
      await waitFramePredicate(clientA, next => {
        const nextSelected = next.split('\n').find(line => line.startsWith('> '))
        return nextSelected !== undefined && nextSelected !== before
      }, 'the Actions highlight moves', 15_000)
    }
    const beforeEnter = await clientA.text()
    expect(beforeEnter.split('\n').some(line => line.startsWith('> ') && line.includes('Fork session')),
      'Fork is the painted selection before commit').toBe(true)
    await clientA.press('Enter')
    const forkFrame = await waitFramePredicate(clientA,
      frame => frame.split('\n').some(line => /^Forked · session-[0-9a-f-]{36}$/u.test(line.trim())),
      'the real Fork reports one full-success canonical child id', 120_000)
    const noticeLine = forkFrame.split('\n').map(line => line.trim())
      .find(line => line.startsWith('Forked · '))
    expect(noticeLine, 'the full-success notice is painted').toMatch(/^Forked · session-[0-9a-f-]{36}$/u)
    expect(noticeLine, 'the packed positive is not a title/attach partial notice').not.toContain(' — ')
    const childId = noticeLine!.replace(/^Forked · /u, '')
    await scene.waitForHostSessionHeader(childId, 'the published child Session header')
    // The official rename is a real post-publication step: wait for its durable
    // title event instead of treating a pre-rename child-log sample as absence.
    await scene.waitForSessionEvent(childId, 0,
      event => event.type === 'session/title'
        && (event.data as { title?: string } | undefined)?.title === 'Topic (3)',
      'the official child title increment to Topic (3)', 60_000)
    const childEvents = durableEvents(scene, childId)
    const childTitles = childEvents.filter(event => event.type === 'session/title')
    expect((childTitles.at(-1)?.data as { title?: string } | undefined)?.title,
      'the official increaseTitle skips the listed collision').toBe('Topic (3)')

    const inventoryAfter = new Set(await scene.sessionIds())
    const added = [...inventoryAfter].filter(id => !inventoryBefore.has(id))
    expect(added, 'Fork published exactly one new Session').toEqual([childId])
    const seedIndex = childEvents.findIndex(event => event.type === 'session/end-seed'
      && (event.data as { inherited?: unknown } | undefined)?.inherited === true)
    expect(seedIndex, 'the child carries the official inherited end-seed lineage marker')
      .toBe(durableXBefore.length)
    // Index 0 is each log's OWN `session` header event; the inherited prefix
    // starts after it and ends at the official inherited end-seed marker.
    expect(childEvents.slice(1, seedIndex),
      'the child prefix is the exact complete source prefix at the official cut')
      .toEqual(durableXBefore.slice(1))
    const childHeader = childEvents[0] as unknown as { readonly cwd?: string } | undefined
    const sourceHeader = durableXBefore[0] as unknown as { readonly cwd?: string } | undefined
    expect(childHeader?.cwd, 'the child is composed in the source workspace').toBe(dirsB.cwd)
    expect(sourceHeader?.cwd, 'the source header names the same client workspace').toBe(dirsB.cwd)

    expect(durableEvents(scene, sessionX), 'the fork mutated B history').toEqual(durableXBefore)
    expect(durableEvents(scene, sessionY), 'the fork mutated A history').toEqual(durableYBefore)
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'the fork switched A').toBe(sessionY)
    expect(lastSurfaceStatus(clientB)?.openSessionId, 'the fork switched B').toBe(sessionX)
    await expectHostIdentityKept(scene, host, hostBefore, 'selected Fork')

    // Explicitly Open the published child through the SAME Browser. The fork
    // was committed from Search results, so Backspace/Shift+Tab returns to Browse.
    await leaveSearchToBrowse(clientA, 'A leaves the fork search context')
    // Membership authority is the official Workspace tree, not the shared cwd.
    // Both B and the published child are painted under the SAME official folder
    // before any explicit Open; a flat/fallback list does not satisfy this.
    const membershipFrame = await waitFramePredicate(clientA, frame => {
      if (!frame.includes('Close [Esc]')) return false
      const sourceFolder = workspaceFolderOfLine(frame, titledSessionRow(frame, 'Topic (1)'))
      const childFolder = workspaceFolderOfLine(frame, titledSessionRow(frame, 'Topic (3)'))
      return sourceFolder !== undefined && sourceFolder === childFolder
        && !sourceFolder.includes('Unassigned')
    }, 'B and the child are grouped in the same official Workspace folder', 60_000)
    expect(workspaceFolderOfLine(membershipFrame, titledSessionRow(membershipFrame, 'Topic (3)')),
      'the child shares the source official Workspace membership')
      .toBe(workspaceFolderOfLine(membershipFrame, titledSessionRow(membershipFrame, 'Topic (1)')))
    await clientA.press('/')
    await waitFrame(clientA, 'Search all workspaces', 'A re-enters search for the child', 30_000)
    await clientA.press('Ctrl+U')
    await clientA.type(childId)
    await clientA.press('Enter')
    await waitFramePredicate(clientA, frame => {
      const selected = frame.split('\n').find(line => line.startsWith('> '))
      return selected !== undefined && frame.includes(`Search: ${childId}`)
        && (frame.includes('Open [Enter]') || frame.includes('Return [Enter]'))
    }, 'the published child result is focused', 60_000)
    await clientA.press('Enter')
    await clientA.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === childId,
      'A explicitly opened the published child',
    )
    expect(lastSurfaceStatus(clientB)?.openSessionId, 'B adopted A forked child').toBe(sessionX)

    await exitClientNormally(clientA, 'workspace fork A')
    await exitClientNormally(clientB, 'workspace fork B')
    await expectHostIdentityKept(scene, host, hostBefore, 'selected Fork after exits')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'selected Fork')
  }
})

test('manages registered workspaces without stopping or deleting their sessions', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    let host = await scene.startHost({ scenario: 'question' })
    // Two Clients with their OWN private directories: A owns the live current
    // Session in its registration; B owns a non-empty Session in the
    // registration A will rename, move and finally remove.
    const dirsA = { home: join(scene.workDir, 'clients', 'workspace-manage-a', 'home'), cwd: join(scene.workDir, 'ws-a') }
    const dirsB = { home: join(scene.workDir, 'clients', 'workspace-manage-b', 'home'), cwd: join(scene.workDir, 'ws-b') }
    for (const dir of [dirsA.home, dirsA.cwd, dirsB.home, dirsB.cwd]) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const clientA = await scene.startClient({ label: 'workspace-manage-a', ...dirsA })
    const sessionA = await openEmptySession(scene, clientA, 'manage A own Session')
    await makeSessionNonblank(scene, clientA, sessionA, 'manage A seed')
    const clientB = await scene.startClient({ label: 'workspace-manage-b', ...dirsB })
    const sessionB = await openEmptySession(scene, clientB, 'manage B Session')
    await makeSessionNonblank(scene, clientB, sessionB, 'manage B seed')
    const hostBefore = await hostIdentity(scene, host)
    const durableABefore = durableEvents(scene, sessionA)
    const inventoryBefore = new Set(await scene.sessionIds())
    // B holds a REAL pending Question while A manages its registration: the
    // removal must neither settle nor stop that work.
    const questionCallId = await triggerQuestion(scene, host, clientB, sessionB, 'manage B held question', 'B held question')
    // The held Question's own durable events (tool/call, …) precede this cut:
    // the Remove must add nothing to B's log while the Question stays pending.
    const durableBAtRemove = durableEvents(scene, sessionB).length
    const sentinel = join(dirsB.cwd, 'sb-5-sentinel.txt')
    writeFileSync(sentinel, 'kept')
    // A third, empty registration is the SURVIVING Folder whose rename and
    // move must persist across the restart (B's own registration is removed).
    const survivorDir = join(scene.workDir, 'ws-survivor')
    mkdirSync(survivorDir, { recursive: true, mode: 0o700 })
    const survivor = await scene.workspaceCreate(survivorDir)
    void survivor

    await openWorkspace(clientA, 'A opens the Workspace to manage registrations')
    await waitFramePredicate(clientA, frame => frame.includes('ws-survivor') && frame.includes('ws-b'),
      'A lists the surviving and the B-owned registrations', 60_000)

    const focusFolder = async (client: SplitProcessClient, title: string, label: string): Promise<void> => {
      for (let step = 0; step < 8; step += 1) {
        const frame = await client.text()
        const selected = frame.split('\n').find(line => line.startsWith('> '))
        if (selected !== undefined && selected.includes(title)) return
        await client.press('Tab')
        await sleep(120)
      }
      throw new Error(`${label}: the ${title} Folder was never selected; frame=${JSON.stringify((await client.text()).slice(0, 2000))}`)
    }
    const openFolderActions = async (client: SplitProcessClient, title: string, label: string): Promise<void> => {
      await focusFolder(client, title, label)
      await client.press('F3')
      await waitFramePredicate(client, frame => frame.includes('Workspace Actions') && frame.includes('Rename workspace [R]'),
        `${label}: Folder Actions page`, 30_000)
    }
    const backToBrowse = async (client: SplitProcessClient, label: string): Promise<void> => {
      await client.press('Escape')
      await waitFramePredicate(client, frame => frame.includes('Sessions ·') && !frame.includes('Workspace Actions'),
        `${label}: back on Browse`, 30_000)
    }

    // RENAME + MOVE the SURVIVING registration: both must read back after the
    // restart through the official registry and a fresh Client's Browse.
    await openFolderActions(clientA, 'ws-survivor', 'A rename survivor')
    await clientA.press('r')
    await waitFramePredicate(clientA, frame => frame.includes('Rename workspace') && frame.includes('Title: ws-survivor'),
      'A rename editor prefilled with the raw title', 30_000)
    await clientA.type(' renamed')
    await clientA.press('Enter')
    await waitFrame(clientA, 'Workspace renamed', 'A rename ACK', 60_000)
    await waitFramePredicate(clientA, frame => frame.includes('Sessions ·') && frame.includes('ws-survivor renamed'),
      'A paints the renamed surviving Folder', 60_000)
    // A freshly registered Folder lands FIRST in the official order, so the only
    // legal step is down.
    await openFolderActions(clientA, 'ws-survivor renamed', 'A move survivor')
    await waitFramePredicate(clientA, frame => frame.includes('Host order: 1 / 3') && frame.includes('Move down [D]') && !frame.includes('Move up [U]'),
      'A states the raw first position with only Move down', 30_000)
    // Move down TWICE so the surviving pair's relative order REALLY differs
    // from the pre-move one: [survivor, ws-b, ws-a] -> [ws-b, ws-a, survivor].
    // After ws-b's removal the durable order is [ws-a, survivor], which a
    // dropped move could never produce.
    for (const step of ['first', 'second']) {
      await clientA.press('d')
      await waitFrame(clientA, 'Workspace moved', `A move ACK (${step})`, 60_000)
      await waitFramePredicate(clientA, frame => frame.includes('Workspace Actions') && frame.includes('Host order:'),
        `A keeps the Folder menu after the ${step} move`, 60_000)
      if (step === 'first') {
        await waitFramePredicate(clientA, frame => frame.includes('Host order: 2 / 3') && frame.includes('Move down [D]'),
          'A states the second position after the first move', 30_000)
      }
    }
    await waitFramePredicate(clientA, frame => frame.includes('Host order: 3 / 3') && !frame.includes('Move down [D]'),
      'A states the last position with no further Move down', 30_000)
    // The real Host order read back from the official registry file, not the
    // Current/Next promotion: [ws-b, ws-a, survivor].
    const registry = JSON.parse(readFileSync(join(scene.installation.dshHome, 'storages', 'workspace.json'), 'utf8')) as {
      global: { workspaceIds: string[] }
      tables: { workspaces: Record<string, { path: string }> }
    }
    const hostOrderPaths = registry.global.workspaceIds.map(id => basename(registry.tables.workspaces[id]!.path))
    expect(hostOrderPaths.slice(0, 3), 'the two moves reached the official registry order').toEqual(['ws-b', 'ws-a', 'ws-survivor'])
    await backToBrowse(clientA, 'A leaves the moved Folder menu')
    await waitFramePredicate(clientA, frame => {
      const lines = frame.split('\n')
      // The Folder's OWN tree row carries the disclosure glyph; the Add-directory
      // row may echo the next-create path tail without being the Folder.
      const survivorAt = lines.findIndex(line => line.includes('▸ ws-survivor renamed') || line.includes('▾ ws-survivor renamed'))
      const aAt = lines.findIndex(line => line.includes('▸ ws-a') || line.includes('▾ ws-a'))
      return aAt >= 0 && survivorAt > aAt
    }, 'A repaints the surviving Folder behind ws-a after the second move', 60_000)
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'rename/move switched A').toBe(sessionA)
    expect(lastSurfaceStatus(clientB)?.openSessionId, 'rename/move switched B').toBe(sessionB)

    // REMOVE B's own registration: Cancel first proves the registry is intact,
    // then the explicit Remove deletes only the registration while B's held
    // Question, Session, directory and sentinel all stay.
    await openFolderActions(clientA, 'ws-b', 'A remove B registration')
    await clientA.press('x')
    await waitFramePredicate(clientA, frame => frame.includes('Remove workspace?') && frame.includes('ws-b')
      && frame.includes('Removes the registration, not files or sessions.') && frame.includes('Does not stop running tasks.'),
      'A paints the exact Remove risk for the B-owned registration', 30_000)
    await clientA.press('Enter')
    await waitFramePredicate(clientA, frame => frame.includes('Workspace Actions') && !frame.includes('Remove workspace?'),
      'A default Cancel returns to the Folder menu', 30_000)
    expect(await scene.sessionIds().then(ids => new Set(ids)), 'Cancel removed a Session').toEqual(inventoryBefore)
    expect(lastSurfaceStatus(clientB)?.openSessionId, 'Cancel switched B').toBe(sessionB)
    await clientA.press('x')
    await waitFramePredicate(clientA, frame => frame.includes('Remove workspace?'), 'A reopens the Remove confirmation', 30_000)
    await clientA.press('Down')
    await clientA.press('Enter')
    await waitFrame(clientA, 'Workspace registration removed', 'A remove ACK', 60_000)
    await waitFramePredicate(clientA, frame => frame.includes('Sessions ·') && !frame.includes('▸ ws-b') && !frame.includes('▾ ws-b'),
      'A no longer lists the removed B registration', 60_000)
    expect(existsSync(dirsB.cwd) && existsSync(sentinel), 'the removed registration left its directory and sentinel in place').toBe(true)
    expect(durableEvents(scene, sessionB).length, 'remove touched the B Session log while its Question stayed pending').toBe(durableBAtRemove)
    expect(durableEvents(scene, sessionA).length, 'remove touched the A Session log').toBe(durableABefore.length)
    expect(new Set(await scene.sessionIds()), 'remove created or deleted a Session').toEqual(inventoryBefore)
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'remove switched A').toBe(sessionA)
    expect(lastSurfaceStatus(clientB)?.openSessionId, 'remove stopped or switched B').toBe(sessionB)
    await expectHostIdentityKept(scene, host, hostBefore, 'Folder management')

    // B's held Question is still answerable and settles normally: nothing was
    // stopped by the registration removal.
    const workIndex = workEvents(host).length
    await answerQuestion(scene, host, clientB, sessionB, questionCallId, workIndex, durableBAtRemove, 'B after removal')
    await makeSessionNonblank(scene, clientB, sessionB, 'manage B after folder removal')
    await waitFramePredicate(clientA, frame => frame.includes('ws-b') === false || frame.includes('Unassigned'),
      'A re-projects the surviving B Session under Unassigned', 60_000)

    // A REAL restart with a fresh Client: the removed registration is not
    // recreated from its directory, the surviving rename and move persist, and
    // B's Session is still listed and can actually be opened.
    for (let step = 0; step < 3 && (await clientA.text()).includes('Sessions ·'); step += 1) {
      await clientA.press('Escape')
      await sleep(250)
    }
    await waitFrameGone(clientA, 'Sessions ·', 'A closes the Workspace before the restart')
    await exitClientNormally(clientA, 'workspace manage A')
    await exitClientNormally(clientB, 'workspace manage B')
    await scene.stopHost(host)
    host = await scene.startHost({ scenario: 'question' })
    const dirsC = { home: join(scene.workDir, 'clients', 'workspace-manage-c', 'home'), cwd: join(scene.workDir, 'ws-c') }
    for (const dir of [dirsC.home, dirsC.cwd]) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const clientC = await scene.startClient({ label: 'workspace-manage-c', ...dirsC })
    const sessionC = await openEmptySession(scene, clientC, 'manage C fresh Client Session')
    await openWorkspace(clientC, 'C opens the Workspace after the restart')
    await waitFramePredicate(clientC, frame => frame.includes('▸ ws-survivor renamed') || frame.includes('▾ ws-survivor renamed'),
      'C reads the durable renamed surviving registration', 60_000)
    const frameC = await clientC.text()
    expect(frameC.includes('▸ ws-b') || frameC.includes('▾ ws-b') || frameC.includes('ws-b ·'), 'the removed B registration was recreated from its directory').toBe(false)
    expect(frameC.includes('Unassigned'), 'the B Session is re-projected under Unassigned').toBe(true)
    const linesC = frameC.split('\n')
    const survivorAt = linesC.findIndex(line => line.includes('ws-survivor renamed'))
    // A's registration is the non-current Folder: it paints as its own collapsed
    // Folder row (its Session title is not painted until expanded).
    const aAt = linesC.findIndex(line => line.includes('▸ ws-a') || line.includes('▾ ws-a'))
    expect(survivorAt, 'the surviving registration is listed').toBeGreaterThanOrEqual(0)
    expect(aAt, 'the A registration is listed').toBeGreaterThanOrEqual(0)
    // Two Move-downs put the survivor BEHIND ws-a in the official order; after
    // ws-b's removal the durable order is [ws-a, survivor] with C's own fresh
    // registration in front (the Current Folder also paints first). A dropped
    // move would have left the survivor in front, so this is distinguishable.
    expect(survivorAt, 'the moved surviving registration follows the A registration after the restart').toBeGreaterThan(aAt)
    expect(existsSync(sentinel), 'the sentinel survived the restart').toBe(true)
    // Expand Unassigned and actually OPEN B's Session through the guarded
    // Resume route: the real row is still openable after its Folder was removed.
    const unassignedRow = linesC.findIndex(line => line.includes('Unassigned'))
    for (let step = 0; step < 10 && unassignedRow >= 0; step += 1) {
      const text = await clientC.text()
      const selected = text.split('\n').find(line => line.startsWith('> '))
      if (selected?.includes('Unassigned')) break
      await clientC.press('Tab')
      await sleep(120)
    }
    await clientC.press('Enter')
    // A unique title paints title-first without the short id; B's real cwd tail
    // is the authoritative anchor for its row under Unassigned.
    await waitFramePredicate(clientC, frame => frame.includes('Unassigned') && frame.includes('/ws-b'),
      'C expands Unassigned and lists the B Session', 60_000)
    await focusSearchResult(clientC, sessionB, 'C selects the B Session to open')
    await clientC.press('Enter')
    const opened = await clientC.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === sessionB,
      'C actually opened the B Session after the restart', 60_000)
    expect(opened.openSessionId, 'the B Session is really openable').toBe(sessionB)
    for (let step = 0; step < 3 && (await clientC.text()).includes('Sessions ·'); step += 1) {
      await clientC.press('Escape')
      await sleep(250)
    }
    await waitFrameGone(clientC, 'Sessions ·', 'C closes the Workspace before exit')
    await exitClientNormally(clientC, 'workspace manage C')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'Workspace management')
  }
})
