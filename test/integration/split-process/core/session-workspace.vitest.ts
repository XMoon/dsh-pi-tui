import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { readOfficialClientRecords } from '../../../support/split-process-client.ts'
import {
  clientCatalogAppliedEpoch,
  createSplitProcessScene,
  composerDraft,
  matchesKnownDraft,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  waitForClientCatalogAppliedAfter,
} from '../../../support/split-process-fixture.ts'
import { submitFirstPrompt, submitLine } from '../../../support/split-process-skills-ui.ts'

function clientDirectories(scene: SplitProcessScene, label: string): {
  home: string
  cwd: string
  cols: number
  rows: number
} {
  const home = join(scene.workDir, 'clients', label, 'home')
  // Distinct Client homes, one shared Host workspace: the sibling Session must
  // be a real row of the same grouped Session Workspace. Wide geometry keeps
  // the Workspace identity and action rows visible during real navigation.
  const cwd = join(scene.workDir, 'client-workspace')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return { home, cwd, cols: 200, rows: 50 }
}

function shortSessionId(id: string): string {
  return id.replace(/^session[-_]/i, '').slice(0, 8)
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

async function waitForComposerDraft(
  client: SplitProcessClient,
  expected: string,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    const draft = composerDraft(await client.text())
    if (matchesKnownDraft(draft, expected)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: composer draft was ${JSON.stringify(draft)}, expected ${JSON.stringify(expected)}`)
    }
    await sleep(25)
  }
}

function searchInputValue(frame: string): string | undefined {
  const row = frame.split('\n').find(line => line.startsWith('Search:'))
  if (row === undefined) return undefined
  return row.slice('Search:'.length).split(/\s{2,}/u)[0]?.trim()
}

function lastSurfaceStatus(client: SplitProcessClient): Record<string, any> | undefined {
  return readOfficialClientRecords(client.recordFile, client.label, { allowIncompleteTail: true })
    .filter(record => record.m4b2s === 'surface-status').at(-1)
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

async function openEmptySession(scene: SplitProcessScene, client: SplitProcessClient, label: string): Promise<string> {
  const before = new Set(await scene.sessionIds())
  const priorCatalogEpoch = clientCatalogAppliedEpoch(scene, client)
  await client.submit('/new')
  const status = await client.waitForSurfaceStatus(
    record => record.sessionOpen === true && record.transport === 'connected'
      && record.surfaceMounted === true && typeof record.openSessionId === 'string'
      && !before.has(record.openSessionId),
    `${label}: empty Session committed`,
  )
  const sessionId = String(status.openSessionId)
  await scene.waitForHostSessionHeader(sessionId, `${label}: Session header`)
  await waitForClientCatalogAppliedAfter(scene, client, priorCatalogEpoch,
    `${label}: new Session transition catalog refresh settled`)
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
  // Re-entering search preserves the previous query. The Search editor is its
  // own owned single-line input; clear it through that editor before typing
  // the new full id, or two visits append into `idid`.
  await client.press('Ctrl+U')
  // The Search editor is the owned input; its own row proves the clear. The
  // result list may legitimately keep a row that names the new id.
  await waitFramePredicate(client, frame => searchInputValue(frame) === '',
    `${label}: previous search query cleared`, 30_000)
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

async function waitForSeedTurn(scene: SplitProcessScene, sessionId: string, eventIndex: number, label: string): Promise<void> {
  await scene.waitForSessionEvent(sessionId, eventIndex,
    event => event.type === 'assistant/message' && JSON.stringify(event.data ?? {}).includes('nonblank seed answer'),
    `${label}: seed answer`)
  await scene.waitForSessionEvent(sessionId, eventIndex, event => event.type === 'turn/end', `${label}: seed Turn end`)
}

async function seedSession(scene: SplitProcessScene, client: SplitProcessClient, cwd: string, label: string): Promise<string> {
  const sessionId = await submitFirstPrompt(scene, client, cwd, `${label}-c1-nonblank-seed`, label)
  await waitForSeedTurn(scene, sessionId, 0, label)
  return sessionId
}

test('persists distinct sibling pin and archive facts across Clients and one real Host restart', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    let host = await scene.startHost({ scenario: 'question' })
    const clientA = await scene.startClient({ label: 'workspace-pin-a', ...clientDirectories(scene, 'workspace-pin-a') })
    const sessionY = await seedSession(scene, clientA, join(scene.workDir, 'client-workspace'), 'pin A seed')
    const clientB = await scene.startClient({ label: 'workspace-pin-b', ...clientDirectories(scene, 'workspace-pin-b') })
    const sessionX = await seedSession(scene, clientB, join(scene.workDir, 'client-workspace'), 'pin B seed')
    await scene.waitForSessionEvent(sessionY, 0, event => event.type === 'session/title',
      'archive sibling first-prompt title settled')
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
    // Exercise archive on the other exact sibling while keeping X pinned.
    // This shares the physical restart, not the two durable registry facts.
    // Leave A in its ordinary current Session before B archives it.
    await leaveSearchToBrowse(clientA, 'A returns to Browse after re-pinning')
    await clientA.press('Escape')
    await waitFrameGone(clientA, 'Sessions ·', 'A leaves the Workspace before the sibling archive')
    await leaveSearchToBrowse(clientB, 'archive actor returns to Browse after the pin round')
    const searchRowTitle = await focusSearchResult(clientB, sessionY, 'B selects the sibling')
    const archivedCut = durableEvents(scene, sessionY)
    await clientB.press('F3')
    await waitFrame(clientB, 'Session Actions', 'B Actions page')
    await clientB.press('Down')
    await clientB.press('Enter')
    await waitFrame(clientB, 'Session archived', 'the Host durably archived the sibling')
    // Hide must exclude the EXACT title-first target row, not merely its
    // archived marker. The settled no-result line proves the post-archive
    // search refresh landed, so a loading frame cannot pass this negative.
    const hiddenAfterArchive = await waitFramePredicate(clientB, frame => {
      const selected = frame.split('\n').find(line => line.startsWith('> '))
      return frame.includes(`Search: ${sessionY}`)
        && (frame.includes('No metadata matches') || frame.includes('No matching sessions'))
        && (selected === undefined || !selected.includes(searchRowTitle))
        && !frame.includes('Archived ·')
    }, 'the archived target row is absent under Hide', 60_000)
    expect(hiddenAfterArchive, 'the archived row still offers Unarchive under Hide').not.toContain('Unarchive [Enter]')

    // Warm unarchive: the real Only view offers Unarchive (never Open), the
    // accepted unarchive restores the row with its original history, and the
    // default Hide view returns without a pin. A is not restarted here.
    await clientB.press('F4')
    await waitFrame(clientB, 'View Options', 'the real View page is open')
    await clientB.press('End')
    await clientB.press('Enter')
    const onlyAfterArchive = await waitFramePredicate(clientB, frame => {
      const selected = frame.split('\n').find(line => line.startsWith('> '))
      return frame.includes(`Search: ${sessionY}`) && selected !== undefined
        && selected.includes('Archived ·') && frame.includes('Unarchive [Enter]')
    }, 'Only paints the exact archived Session row', 60_000)
    expect(onlyAfterArchive).toContain(`${shortSessionId(sessionY)} · `)
    await clientB.press('Enter')
    await waitFrame(clientB, 'Session unarchived', 'the real Unarchive succeeds')
    expect(durableEvents(scene, sessionY), 'the warm archive/unarchive mutated Session history').toEqual(archivedCut)
    await clientB.press('F4')
    await waitFrame(clientB, 'View Options', 'B restores the default Hide filter')
    await clientB.press('Home')
    for (let step = 0; step < 5; step += 1) await clientB.press('Down')
    await clientB.press('Enter')
    await waitFramePredicate(clientB, frame => {
      const selected = frame.split('\n').find(line => line.startsWith('> '))
      return frame.includes(`Search: ${sessionY}`) && selected !== undefined
        && !selected.includes('Archived ·')
        && (frame.includes('Open [Enter]') || frame.includes('Return [Enter]'))
        && frame.includes(`${shortSessionId(sessionY)} · `) && !frame.includes('[pinned]')
    }, 'the real unarchived row returns under Hide without a pin', 60_000)
    expect(lastSurfaceStatus(clientB)?.openSessionId, 'the warm archive round switched B').toBe(sessionX)
    expect(clientA.closed, 'the warm archive round restarted or stopped A').toBe(false)

    // Re-archive through the SAME real Browser; the durable history still does
    // not move, and the later cold restart reads this second archive. The Hide
    // restore leaves focus on the results list, so return to Browse first and
    // let the helper clear its preserved query from the real search editor.
    await leaveSearchToBrowse(clientB, 'B returns to Browse before the second archive')
    await focusSearchResult(clientB, sessionY, 'B selects the sibling to archive again')
    await clientB.press('F3')
    await waitFrame(clientB, 'Session Actions', 'B Actions page before the second archive')
    await clientB.press('Down')
    await clientB.press('Enter')
    await waitFrame(clientB, 'Session archived', 'the Host durably re-archived the sibling')
    expect(durableEvents(scene, sessionY), 'the re-archive mutated Session history').toEqual(archivedCut)

    const hostBeforeRestart = await hostIdentity(scene, host)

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
    // Auto-title is independent of the authored seed. Read the durable pin
    // through the exact Session's admitted Actions page, not its display title.
    await focusSearchResult(clientC, sessionX, 'C selects the pinned sibling to archive')
    await clientC.press('F3')
    await waitFrame(clientC, 'Session Actions', 'C opens the pinned Actions page', 30_000)
    await waitFramePredicate(clientC, frame => frame.includes('Session Actions')
      && frame.includes(shortSessionId(sessionX)) && frame.includes('Unpin session [P]'),
    'the fresh Client reads the durable pin of the exact sibling', 60_000)
    // Archive removes the pin and Unarchive never restores it.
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
    await waitFramePredicate(clientC, frame => frame.includes(`Search: ${sessionX}`)
      && frame.split('\n').some(line => line.startsWith('> '))
      && frame.includes('Open [Enter]'),
    'the same exact search restores the ordinary result', 60_000)
    await clientC.press('F3')
    await waitFramePredicate(clientC, frame => frame.includes('Session Actions') && frame.includes(shortSessionId(sessionX))
      && frame.includes('Pin session [P]') && !frame.includes('Unpin session [P]'),
    'Unarchive restores the row without restoring the archived pin', 60_000)
    expect(transcriptEvents(durableEvents(scene, sessionX)), 'archive/unarchive + pin rounds mutated B history')
      .toEqual(transcriptEvents(durableXBefore))
    expect(transcriptEvents(durableEvents(scene, sessionY)), 'the whole pin round trip mutated A history')
      .toEqual(transcriptEvents(durableYBefore))
    expect(new Set(await scene.sessionIds()), 'the pin round trip created/removed a Session').toEqual(inventoryAfterRestart)
    expect(lastSurfaceStatus(clientC)?.openSessionId, 'the pin round trip switched the fresh Client').toBe(sessionC)

    await clientC.press('Escape')
    await waitFramePredicate(clientC, frame => frame.includes(`Search: ${sessionX}`)
      && frame.includes('Open [Enter]'), 'C closes the proved Actions page', 30_000)
    await leaveSearchToBrowse(clientC, 'C returns from the exact search result')

    await waitFramePredicate(clientC, frame => frame.includes('Sessions ·') && frame.includes('▾'),
      'the fresh Client reads the restored membership', 60_000)
    // Titles can be provider-generated or fallback text. Prove the exact
    // durable Session is excluded by Hide and recovered by Only after restart.
    await clientC.press('/')
    await waitFrame(clientC, 'Search all workspaces', 'C searches under default Hide')
    await clientC.press('Ctrl+U')
    await waitFramePredicate(clientC, frame => searchInputValue(frame) === '',
      'C clears the pin search before reading the archived sibling', 30_000)
    await clientC.type(sessionY)
    await waitFramePredicate(clientC, frame =>
      frame.includes(`Search: ${sessionY}`)
        && (frame.includes('No metadata matches') || frame.includes('No matching sessions'))
        && !frame.includes('Unarchive [Enter]'),
    'the exact archived sibling is hidden after restart', 60_000)
    await clientC.press('Shift+Tab')
    await waitFramePredicate(clientC, frame =>
      frame.includes('Close [Esc]') && (frame.includes('▾') || frame.includes('▸')),
    'C returns to Browse before changing the archive filter', 30_000)
    await clientC.press('F4')
    await waitFrame(clientC, 'View Options', 'the fresh Client opens View')
    await clientC.press('End')
    await clientC.press('Enter')
    await waitFrame(clientC, 'Archived only', 'C applies the archive filter')
    await clientC.press('/')
    await waitFrame(clientC, 'Search all workspaces', 'C searches under Only')
    await clientC.press('Ctrl+U')
    await waitFramePredicate(clientC, frame => searchInputValue(frame) === '',
      'C clears the previous search', 30_000)
    await clientC.type(sessionY)
    await waitFramePredicate(clientC, frame =>
      frame.includes(`Search: ${sessionY}`) && frame.includes('Archived ·'),
    'the exact archived sibling is found after restart', 60_000)
    await clientC.press('Enter')
    const selectedArchived = await waitFramePredicate(clientC, frame => {
      const selected = frame.split('\n').find(line => line.startsWith('> '))
      return frame.includes(`Search: ${sessionY}`) && selected !== undefined
        && selected.includes('Archived ·') && frame.includes('Unarchive [Enter]')
        && frame.includes(`${shortSessionId(sessionY)} · `)
    }, 'the exact archived row is the painted recovery selection', 30_000)
    expect(selectedArchived, 'the archived row was offered as Open/Return')
      .not.toMatch(/\b(?:Open|Return) \[Enter\]/u)
    expect(durableEvents(scene, sessionY), 'archive read-back never mutates Session history').toEqual(archivedCut)
    await leaveSearchToBrowse(clientC, 'C returns from the archived result')
    await clientC.press('Escape')
    await waitFrameGone(clientC, 'Sessions ·', 'C closes the Workspace before exit')
    await waitForComposerDraft(clientC, '', 'C restores the ordinary empty composer before exit')
    await exitClientNormally(clientC, 'workspace pin C')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'Workspace durable pin and archive')
  }
})

interface HostWorkspaceEnvironmentRecord {
  readonly workspaceId: string
  readonly title: string
  readonly defaultEnvironmentId: string
  readonly resources: readonly string[]
}

function readHostWorkspaceEnvironments(scene: SplitProcessScene): HostWorkspaceEnvironmentRecord[] {
  const document = JSON.parse(readFileSync(join(scene.installation.dshHome, 'storages', 'workspace.json'), 'utf8')) as {
    readonly tables?: {
      readonly environments?: Record<string, { readonly resources?: readonly { readonly kind?: string; readonly path?: string }[] }>
      readonly workspaces?: Record<string, { readonly title?: string; readonly defaultEnvironmentId?: string }>
    }
  }
  const environments = new Map<string, readonly string[]>()
  for (const [environmentId, record] of Object.entries(document.tables?.environments ?? {})) {
    const resources = (record.resources ?? [])
      .filter(resource => resource.kind === 'dir' && typeof resource.path === 'string')
      .map(resource => String(resource.path))
    environments.set(environmentId, resources)
  }
  const records: HostWorkspaceEnvironmentRecord[] = []
  for (const [workspaceId, record] of Object.entries(document.tables?.workspaces ?? {})) {
    const environmentId = record.defaultEnvironmentId
    if (typeof environmentId !== 'string') continue
    records.push({
      workspaceId,
      title: String(record.title ?? ''),
      defaultEnvironmentId: environmentId,
      resources: environments.get(environmentId) ?? [],
    })
  }
  return records
}

async function selectWorkspaceFolder(client: SplitProcessClient, title: string, label: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const frame = await client.text()
    const selected = frame.split('\n').find(line => line.startsWith('> '))
    if (selected?.includes(`▾ ${title}`) || selected?.includes(`▸ ${title}`)) return
    await client.press('Tab')
    await waitFramePredicate(client, next => {
      const line = next.split('\n').find(row => row.startsWith('> '))
      return line !== undefined && line !== selected
    }, `${label}: Folder ring moved`, 30_000)
  }
  throw new Error(`${label}: could not select Folder ${JSON.stringify(title)}`)
}

async function addFolderThroughChooser(client: SplitProcessClient, path: string, label: string): Promise<void> {
  await client.press('a')
  await waitFrame(client, 'Host directory:', `${label}: chooser opened`, 30_000)
  await client.press('Ctrl+U')
  await waitFramePredicate(client, frame => {
    const row = frame.split('\n').find(line => line.startsWith('Host directory:'))
    return row !== undefined && row.slice('Host directory:'.length).trim() === ''
  },
    `${label}: chooser cleared`, 30_000)
  await client.type(path)
  await waitFramePredicate(client, frame => frame.includes('Host directory:') && frame.includes(path),
    `${label}: path typed`, 30_000)
  await client.press('Enter')
  await waitFramePredicate(client, frame => !frame.includes('Host directory:') && frame.includes('Edit folders ·'),
    `${label}: path added to the draft`, 30_000)
}

test('edits Workspace folders through the official Host environment and reflects them live on a second Client', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'question' })
    const cwd = join(scene.workDir, 'client-workspace')
    const clientA = await scene.startClient({ label: 'workspace-env-a', ...clientDirectories(scene, 'workspace-env-a') })
    const sessionA = await seedSession(scene, clientA, cwd, 'env A seed')
    const activeSessionBefore = lastSurfaceStatus(clientA)?.openSessionId
    expect(activeSessionBefore, 'A has a real active Session before the folder edit').toBe(sessionA)
    const eventsBefore = durableEvents(scene, sessionA)
    const canonicalCwd = realpathSync(cwd)
    const initialWorkspace = readHostWorkspaceEnvironments(scene)
      .find(record => record.resources.includes(canonicalCwd))
    expect(initialWorkspace, 'the seeded Host Workspace has a persisted default environment').toBeDefined()
    const workspaceTitle = initialWorkspace!.title

    const clientB = await scene.startClient({ label: 'workspace-env-b', ...clientDirectories(scene, 'workspace-env-b') })
    await openWorkspace(clientB, 'B opens its live Session Workspace')
    await selectWorkspaceFolder(clientB, workspaceTitle, 'B selects the shared Folder')
    await clientB.press('F3')
    await waitFrame(clientB, 'Workspace Actions', 'B opens Folder Actions')
    await waitFramePredicate(clientB, frame => frame.includes(workspaceTitle) && frame.includes(canonicalCwd),
      'B paints the original Host main directory before the edit', 60_000)
    expect(await clientB.text(), 'B initially has one main directory').not.toContain('(+')

    const newMainDir = join(scene.workDir, 'workspace-env-new-main')
    const extraDir = join(scene.workDir, 'workspace-env-extra')
    const missingDir = join(scene.workDir, 'workspace-env-missing')
    mkdirSync(newMainDir, { recursive: true, mode: 0o700 })
    mkdirSync(extraDir, { recursive: true, mode: 0o700 })
    const canonicalNewMain = realpathSync(newMainDir)
    const canonicalExtra = realpathSync(extraDir)

    await openWorkspace(clientA, 'A opens its Session Workspace for the folder edit')
    await selectWorkspaceFolder(clientA, workspaceTitle, 'A selects the shared Folder')
    await clientA.press('F3')
    await waitFrame(clientA, 'Workspace Actions', 'A opens Folder Actions')
    await clientA.press('e')
    await waitFrame(clientA, `Edit folders · ${workspaceTitle}`, 'A opens the same-lease folders editor')

    await addFolderThroughChooser(clientA, extraDir, 'A adds the extra directory')
    await addFolderThroughChooser(clientA, newMainDir, 'A adds the new main directory')
    await addFolderThroughChooser(clientA, missingDir, 'A adds a nonexistent directory')
    await clientA.press('Up')
    await waitFramePredicate(clientA, frame => frame.split('\n').some(line => line.startsWith('> ') && line.includes(newMainDir)),
      'A selects the new main directory', 30_000)
    await clientA.press('m')
    await waitFramePredicate(clientA, frame => frame.split('\n').some(line => line.startsWith('> ') && line.includes(newMainDir) && line.includes('[main]')),
      'A makes the new directory main', 30_000)

    // The Host refuses the nonexistent new entry with the real environment
    // refusal; the draft is kept and checkResources marks it unavailable.
    await clientA.press('s')
    await waitFramePredicate(clientA, frame => frame.includes('[unavailable]') && frame.includes('Edit folders ·'),
      'the Host refusal keeps the draft and marks the missing directory unavailable', 60_000)
    const refusedFrame = await clientA.text()
    expect(refusedFrame).toContain(newMainDir)
    expect(refusedFrame).toContain(extraDir)
    expect(refusedFrame).toContain(missingDir)
    expect(refusedFrame).toContain('[unavailable]')
    expect(readHostWorkspaceEnvironments(scene).find(record => record.workspaceId === initialWorkspace!.workspaceId)?.resources)
      .toEqual([canonicalCwd])

    // Remove the rejected entry and save the valid list through the real Host.
    await clientA.press('End')
    await clientA.press('Up')
    await waitFramePredicate(clientA, frame => frame.split('\n').some(line => line.startsWith('> ') && line.includes(missingDir)),
      'A selects the rejected directory', 30_000)
    await clientA.press('x')
    await waitFramePredicate(clientA, frame => !frame.includes(missingDir),
      'A removes the rejected directory from the draft', 30_000)
    await clientA.press('s')
    await waitFrame(clientA, 'Workspace folders updated', 'A saves the valid folder list through the Host', 120_000)
    await waitFrameGone(clientA, 'Edit folders ·', 'A returns to Browse after the save', 60_000)

    // ① Host durable readback of the official workspaceRegistry.environments.
    const persisted = readHostWorkspaceEnvironments(scene)
      .find(record => record.workspaceId === initialWorkspace!.workspaceId)
    expect(persisted, 'the edited environment remains persisted on the Host').toBeDefined()
    expect(persisted!.resources).toEqual([canonicalNewMain, canonicalCwd, canonicalExtra])

    // ② Client B receives the live environment + upsert and repaints the new
    // main directory and additional-directory count without reopening.
    await waitFramePredicate(clientB, frame => frame.includes('Workspace Actions')
      && frame.includes(canonicalNewMain) && frame.includes('(+2)'),
    'B reflects the new main directory and additional folders live', 60_000)

    // ③ The active Session intent and its durable log are untouched.
    expect(lastSurfaceStatus(clientA)?.openSessionId, 'A keeps its active Session').toBe(sessionA)
    expect(lastSurfaceStatus(clientB)?.openSessionId, 'B never switched Session').toBeUndefined()
    expect(durableEvents(scene, sessionA), 'the environment edit never appended Session events')
      .toEqual(eventsBefore)

    for (const [client, label] of [[clientA, 'A'], [clientB, 'B']] as const) {
      for (let step = 0; step < 6; step += 1) {
        const frame = await client.text()
        if (!frame.includes('Sessions ·') && !frame.includes('Edit folders ·') && !frame.includes('Workspace Actions')) break
        await client.press('Escape')
        await sleep(250)
      }
      await waitFramePredicate(client, frame => !frame.includes('Sessions ·')
        && !frame.includes('Edit folders ·') && !frame.includes('Workspace Actions'),
      `${label} closes the Workspace before exit`, 30_000)
      await exitClientNormally(client, `workspace env ${label}`)
    }
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'Workspace environment edit')
  }
}, 600_000)
