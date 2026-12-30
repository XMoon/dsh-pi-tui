/**
 * Packed Split-process qualification of the optional native Timeline surface:
 * real installed Host timeline tools, projections, Plugin Manager live bundle
 * toggles, /timeline RPC + RemoteSessionWriter actions, official /timeline
 * command, Todo coexistence, historical receipts and PTC nested receipts.
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import {
  createSplitProcessScene,
  toggleTimelineBundle,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { composerDraft, matchesKnownDraft } from '../../../support/split-process-fixture.ts'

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

function timelineDockLine(frame: string): string | undefined {
  return frame.split('\n').find(line => /^Timeline\s+\d+\.\d+%/u.test(line))
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 120_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (predicate()) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: condition not met within ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

function clientLogPath(scene: SplitProcessScene, client: SplitProcessClient): string {
  return join(
    scene.installation.dshHome,
    'logs',
    'pi-tui-runtime',
    'client',
    `runtime-${String(client.ready.businessPid)}.log`,
  )
}

function catalogAppliedEpoch(logPath: string): number {
  let text: string
  try {
    text = readFileSync(logPath, 'utf8')
  } catch {
    return -1
  }
  let epoch = -1
  for (const line of text.split('\n')) {
    if (!line.includes('catalog applied')) continue
    const match = /catalog applied epoch=(\d+)/u.exec(line)
    if (match !== null) epoch = Math.max(epoch, Number(match[1]))
  }
  return epoch
}

function cellOf(frame: string, needle: string, occurrence: 'first' | 'last' = 'last'): { row: number; col: number } {
  const lines = frame.split('\n')
  const indices = lines.flatMap((line, row) => line.includes(needle) ? [{ row, col: line.indexOf(needle) }] : [])
  const match = occurrence === 'first' ? indices[0] : indices.at(-1)
  if (match === undefined) {
    throw new Error(`${JSON.stringify(needle)} is not painted; frame=${JSON.stringify(frame.slice(-4000))}`)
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

async function enterDraft(client: SplitProcessClient, text: string, label: string): Promise<void> {
  await client.type(text)
  await waitForFrame(client, frame => matchesKnownDraft(composerDraft(frame), text), `${label}: exact draft ${JSON.stringify(text)}`)
}

async function submitDraft(client: SplitProcessClient, text: string, label: string): Promise<void> {
  await enterDraft(client, text, label)
  await client.press('Enter')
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

async function openEmptySession(scene: SplitProcessScene, client: SplitProcessClient, label: string): Promise<string> {
  await waitForText(client, '❯', `${label}: composer ready`)
  const logPath = clientLogPath(scene, client)
  const priorCatalogEpoch = catalogAppliedEpoch(logPath)
  const before = new Set(await scene.sessionIds())
  await client.submit('/new')
  const status = await client.waitForSurfaceStatus(
    record => record.sessionOpen === true && record.transport === 'connected'
      && record.surfaceMounted === true && typeof record.openSessionId === 'string'
      && !before.has(record.openSessionId),
    `${label}: empty /new Session opened`,
  )
  const sessionId = String(status.openSessionId)
  await scene.waitForHostSessionHeader(sessionId, `${label}: Session header`)
  // The transition barrier stays frozen through the committed owner's live
  // hydration and catalog refresh; a submission sent in that window is
  // deliberately refused with "a session transition is in progress". The
  // catalog commit is the last async step and logs its applied epoch before
  // the barrier unfreezes in the same event-loop turn, so a keystroke sent
  // after this record is processed only once the new Session is writable.
  await waitForCondition(
    () => catalogAppliedEpoch(logPath) > priorCatalogEpoch,
    `${label}: new Session transition catalog refresh settled`,
  )
  return sessionId
}

async function disposeScene(scene: SplitProcessScene, primary: unknown): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      const message = primary instanceof Error ? primary.message : String(primary)
      throw new AggregateError([primary, cleanupError], `Timeline split-process test and Scene cleanup both failed; primary=${message}`)
    }
    throw cleanupError
  }
}

async function submitPrompt(client: SplitProcessClient, text: string, label: string): Promise<void> {
  await submitDraft(client, text, label)
}

test('the disabled Timeline profile stays absent and keeps normal Todo Ctrl+T and dock click behavior', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let client: SplitProcessClient | undefined
  try {
    // Profile HMR treats unrecorded files within its coarse 2s filesystem
    // timestamp window as possibly changed; let the freshly installed profile
    // settle before Host app readiness records its baseline.
    await sleep(2500)
    const host: SplitProcessHostHandle = await scene.startHost({ scenario: 'timeline', enableTimeline: true })
    const toggled = await toggleTimelineBundle(host, 'disable-default', false)
    expect(toggled.application, `profile bundle deselection applies live through Host Plugin Manager: ${JSON.stringify(toggled)}`).toBe('applied')
    const dirs = clientDirectories(scene, 'timeline-disabled')
    client = await scene.startClient({
      label: 'timeline-disabled', home: dirs.home, cwd: dirs.cwd, cols: 120, rows: 36,
    })
    const sessionId = await openEmptySession(scene, client, 'disabled Timeline')
    await submitPrompt(client, 'timeline-todo prompt', 'disabled todo_write prompt')
    await waitForEvent(scene, sessionId, event => event.type === 'tool/call' && (event.data as any)?.name === 'todo_write', 'real todo_write tool call')
    await waitForEvent(scene, sessionId, event => event.type === 'turn/end', 'disabled todo_write turn end')
    await waitForText(client, '2 active · Preserved todo item', 'normal Todo dock summary')
    const frame = await client.text()
    expect(timelineDockLine(frame), 'Timeline dock is absent while the bundle is disabled').toBeUndefined()
    expect(frame, 'Timeline title is absent while disabled').not.toMatch(/Timeline\s+\d/u)

    await client.press('Ctrl+T')
    await waitForFrame(client, candidate => candidate.includes('Second saved todo') && candidate.includes('Todo'), 'Ctrl+T opens inline Todo panel')
    await client.press('Ctrl+T')
    await waitForFrame(client, candidate => !candidate.includes('Second saved todo') && candidate.includes('2 active · Preserved todo item') && candidate.includes('☑'), 'Ctrl+T closes inline Todo panel')
    await clickCell(client, '☑', 'normal Todo dock click', 2)
    await waitForFrame(client, candidate => candidate.includes('Second saved todo'), 'dock click opens inline Todo panel')
    await client.press('Ctrl+T')
    await waitForFrame(client, candidate => !candidate.includes('Second saved todo') && candidate.includes('2 active · Preserved todo item') && candidate.includes('☑'), 'Todo summary returns after closing panel')

    const events = durableEvents(scene, sessionId)
    expect(events.some(event => String(event.type).startsWith('plugin:timeline/')), 'no Timeline records while disabled').toBe(false)
    expect(events.some(event => event.type === 'tool/call' && (event.data as any)?.name?.startsWith?.('timeline_')), 'no Timeline tools while disabled').toBe(false)
    await client.exitGracefully()
    client = undefined
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
}, 600_000)

test('the enabled Timeline profile qualifies dock, overlay, actions, Todo coexistence, HMR toggles, receipts and PTC', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let client: SplitProcessClient | undefined
  let narrow: SplitProcessClient | undefined
  try {
    // See the disabled-profile case: let the fresh profile files age past the
    // HMR coarse timestamp window before Host readiness records its baseline.
    await sleep(2500)
    const host: SplitProcessHostHandle = await scene.startHost({ scenario: 'timeline', enableTimeline: true })
    const dirs = clientDirectories(scene, 'timeline-main')
    client = await scene.startClient({
      label: 'timeline-main', home: dirs.home, cwd: dirs.cwd, cols: 120, rows: 36,
    })
    const sessionId = await openEmptySession(scene, client, 'enabled Timeline')

    // Real Host Timeline tools create the plan and emit a frozen receipt.
    await submitPrompt(client, 'timeline-create prompt', 'timeline create prompt')
    await waitForEvent(scene, sessionId, event => event.type === 'tool/call' && (event.data as any)?.name === 'timeline_tree', 'real timeline_tree call')
    await waitForEvent(scene, sessionId, event => event.type === 'tool/call' && (event.data as any)?.name === 'timeline_tasks', 'real timeline_tasks call')
    await waitForEvent(scene, sessionId, event => event.type === 'plugin:timeline/tree', 'durable timeline tree record')
    await waitForEvent(scene, sessionId, event => event.type === 'turn/end', 'timeline creation turn end')
    const dockFrame = await waitForFrame(
      client,
      frame => timelineDockLine(frame)?.includes('Split Timeline Plan') === true
        && timelineDockLine(frame)?.includes('22.22%') === true,
      'Timeline dock reflects official measureAll progress',
    )
    expect(timelineDockLine(dockFrame)).toContain('Split Timeline Plan')
    expect(dockFrame).not.toContain('☑')

    // Open the overlay from the AltScreen dock click (real pointer path).
    await clickCell(client, 'Split Timeline Plan', 'Timeline dock row', 4)
    await waitForText(client, '[Tasks]', 'dock click opens Tasks overlay')
    await waitForText(client, 'Design Timeline surface', 'tree rows visible')
    await clickCell(client, '[Reports (0)]', 'Reports tab', 2)
    await waitForText(client, 'No reports yet.', 'empty Reports tab')
    await clickCell(client, '[Tasks]', 'Tasks tab', 2)
    await waitForText(client, 'Design Timeline surface', 'Tasks tab restored')
    await client.press('Enter')
    await waitForText(client, 'Status: ‣ Active', 'detail drill-down shows task status')
    await waitForText(client, 'Request Pause', 'detail exposes write actions')

    // Live composer draft must stay untouched by every Timeline action.
    await client.press('Escape')
    await waitForText(client, 'Esc close', 'detail back returns to the stacked list view')
    await client.press('Escape')
    await waitForTextGone(client, '[Tasks]', 'overlay closed before draft test')
    await enterDraft(client, 'draft-keep-timeline', 'composer draft before Timeline actions')
    await client.press('Ctrl+T')
    await waitForText(client, '[Tasks]', 'Ctrl+T opens Timeline overlay')
    await client.press('Enter')
    await waitForText(client, 'Status: ‣ Active', 'task detail open for actions')

    // Priority + pause + resume + annotation through /timeline RPC and writer.
    await clickCell(client, 'Priority: P1', 'priority P1 action', 2)
    await waitForEvent(scene, sessionId, event => event.type === 'plugin:timeline/priority'
      && JSON.stringify(event.data ?? {}).includes('"P1"'), 'durable timeline priority P1')
    await clickCell(client, 'Request Pause', 'request pause action', 2)
    await waitForEvent(scene, sessionId, event => event.type === 'plugin:timeline/annotation'
      && (event.data as any)?.annotation?.control?.action === 'pause', 'durable pause request annotation')
    await waitForEvent(scene, sessionId, event => event.type === 'plugin:timeline/delivery'
      && (event.data as any)?.delivery === 'accepted', 'durable pause delivery accepted')
    await waitForText(client, 'Pause requested', 'pause settled notice')

    // Select the pending task and request Continue.
    await client.press('Escape')
    await waitForText(client, 'Esc close', 'detail back returns to the task list')
    await client.press('Down')
    await client.press('Enter')
    await waitForText(client, 'Verify split host', 'pending task detail selected')
    await waitForText(client, 'Request Continue', 'continue action exposed')
    await clickCell(client, 'Request Continue', 'request continue action', 2)
    await waitForEvent(scene, sessionId, event => event.type === 'plugin:timeline/annotation'
      && (event.data as any)?.annotation?.control?.action === 'resume', 'durable resume request annotation')
    await waitForEvent(scene, sessionId, event => event.type === 'plugin:timeline/delivery'
      && (event.data as any)?.delivery === 'accepted', 'durable resume delivery accepted')

    // Annotation input + saved discussion.
    await clickCell(client, 'Add Discussion…', 'add discussion action', 2)
    await waitForText(client, 'Enter save', 'annotation input active')
    await client.type('split note hello')
    await client.press('Enter')
    await waitForEvent(scene, sessionId, event => event.type === 'plugin:timeline/annotation'
      && JSON.stringify(event.data ?? {}).includes('split note hello'), 'durable saved annotation')
    await waitForText(client, 'Discussion saved and posted to the conversation.', 'annotation saved notice')
    await client.press('Escape')
    await waitForText(client, 'Esc close', 'detail back after annotation save')
    await client.press('Escape')
    await waitForTextGone(client, '[Tasks]', 'overlay closed after actions')
    await waitForFrame(client, frame => composerDraft(frame) === 'draft-keep-timeline', 'composer draft retained after Timeline actions')
    await client.press('Ctrl+U')
    await waitForFrame(client, frame => composerDraft(frame) === '', 'composer draft cleared')

    // Official /timeline command success opens the overlay (even with no tree
    // on a second narrow Client); Ctrl+T closes it, and invalid args fail.
    await submitPrompt(client, '/timeline', 'bare /timeline command')
    await waitForText(client, '[Tasks]', 'official /timeline success opens overlay')
    await client.press('Ctrl+T')
    await waitForTextGone(client, '[Tasks]', 'Ctrl+T closes /timeline-opened overlay')
    await submitDraft(client, '/timeline bad-arg', 'invalid /timeline command')
    const invalidFrame = await waitForText(client, 'Use /timeline @plan.timeline.json', 'official /timeline usage error')
    expect(invalidFrame).not.toContain('[Tasks]')
    await waitForFrame(client, frame => matchesKnownDraft(composerDraft(frame), '/timeline bad-arg'), 'invalid command restores draft')
    await client.press('Ctrl+U')

    // Real Todo coexistence through a real plugin unload/reload cycle.
    const coexistence = await toggleTimelineBundle(host, 'disable-coexist', false)
    expect(coexistence.application).toBe('applied')
    await waitForFrame(client, frame => timelineDockLine(frame) === undefined, 'Timeline dock withdrawn after live disable')
    await submitPrompt(client, 'timeline-todo prompt', 'real todo_write while Timeline unloaded')
    await waitForEvent(scene, sessionId, event => event.type === 'tool/call' && (event.data as any)?.name === 'todo_write', 'real todo_write call')
    await waitForText(client, '2 active · Preserved todo item', 'Todo dock restored while Timeline disabled')
    await client.press('Ctrl+T')
    await waitForText(client, 'Second saved todo', 'inline Todo panel opened before Timeline re-enable')
    const reenabled = await toggleTimelineBundle(host, 'enable-coexist', true)
    expect(reenabled.application).toBe('applied')
    const coexistFrame = await waitForFrame(
      client,
      frame => timelineDockLine(frame)?.includes('Split Timeline Plan') === true,
      'Timeline dock returns after re-enable without auto-opening',
    )
    expect(coexistFrame).not.toContain('Second saved todo')
    expect(coexistFrame).not.toContain('☑')
    expect(coexistFrame).not.toContain('[Tasks]')
    await client.press('Ctrl+T')
    await waitForText(client, '[Tasks]', 'overlay open for Todo coexistence')
    await clickCell(client, '[Todo (2)]', 'conditional read-only Todo tab', 2)
    const todoTab = await waitForFrame(
      client,
      frame => frame.includes('Saved Todo items · read-only snapshot') && frame.includes('Preserved todo item'),
      'conditional read-only Todo view',
    )
    expect(todoTab).toContain('Second saved todo')
    expect(todoTab).not.toContain('Request Pause')
    await client.press('Escape')
    await waitForTextGone(client, '[Tasks]', 'overlay closed before withdrawal')

    // Withdraw an open overlay and dock with zero session events, preserving
    // the composer draft, then re-enable without auto-opening the overlay.
    await enterDraft(client, 'draft-survives-withdraw', 'draft before withdrawal')
    await client.press('Ctrl+T')
    await waitForText(client, '[Tasks]', 'overlay open before withdrawal')
    const eventsBeforeWithdraw = durableEvents(scene, sessionId).length
    const withdrawn = await toggleTimelineBundle(host, 'disable-final', false)
    expect(withdrawn.application).toBe('applied')
    await waitForFrame(
      client,
      frame => !frame.includes('[Tasks]') && timelineDockLine(frame) === undefined,
      'Timeline overlay and dock withdrawn',
    )
    await waitForText(client, '2 active · Preserved todo item', 'Todo dock restores automatically')
    await waitForFrame(client, frame => composerDraft(frame) === 'draft-survives-withdraw', 'draft intact across withdrawal')
    expect(durableEvents(scene, sessionId).length, 'dynamic disable emits zero session events').toBe(eventsBeforeWithdraw)
    await client.press('Ctrl+U')
    const enabledAgain = await toggleTimelineBundle(host, 'enable-final', true)
    expect(enabledAgain.application).toBe('applied')
    const finalFrame = await waitForFrame(
      client,
      frame => timelineDockLine(frame)?.includes('Split Timeline Plan') === true,
      're-enabled Timeline dock returns',
    )
    expect(finalFrame).not.toContain('[Tasks]')

    // Historical top-level receipt: the fresh task update renders a frozen receipt.
    await submitPrompt(client, 'timeline-receipt prompt', 'timeline receipt prompt')
    const receiptEvent = await waitForEvent(scene, sessionId, event => event.type === 'tool/result'
      && (event.data as any)?.meta?.timeline?.version === 1, 'durable tool/result meta.timeline receipt')
    expect(JSON.stringify(receiptEvent.event.data)).toContain('Split Timeline Plan')
    await waitForText(client, '22.22% → 44.44%', 'top-level frozen receipt preview')
    await waitForEventAfter(scene, sessionId, receiptEvent.index, event => event.type === 'turn/end', 'receipt turn end')
    // Error timeline_tasks keeps the generic error path (no fabricated receipt).
    await submitPrompt(client, 'timeline-error prompt', 'timeline error prompt')
    const errorCall = await waitForEvent(scene, sessionId, event => event.type === 'tool/call'
      && String((event.data as any)?.callId ?? '').startsWith('timeline-error'), 'error timeline_tasks call')
    const errorResult = await waitForEventAfter(scene, sessionId, errorCall.index,
      event => event.type === 'tool/result', 'error timeline_tasks result')
    expect((errorResult.event.data as any)?.meta?.timeline, 'failed timeline_tasks never carries a receipt').toBeUndefined()
    await waitForText(client, '✗ timeline_tasks missing-tree-id', 'generic timeline_tasks error card')
    await waitForEventAfter(scene, sessionId, errorResult.index, event => event.type === 'turn/end', 'timeline error turn end')

    // Explicit ptc preset: nested timeline_tasks receipt through real run_code.
    await submitPrompt(client, '/preset default ptc', 'set ptc preset default')
    await waitForText(client, 'default preset set: ptc', 'ptc default accepted')
    const ptcSession = await openEmptySession(scene, client, 'ptc Timeline')
    await submitPrompt(client, '/preset status', 'ptc preset status')
    await waitForText(client, 'preset: ptc', 'ptc preset accepted')
    await submitPrompt(client, 'timeline-ptc prompt', 'PTC nested timeline prompt')
    await waitForEvent(scene, ptcSession, event => event.type === 'tool/ptc-dispatch'
      && (event.data as any)?.name === 'timeline_tasks'
      && (event.data as any)?.meta?.timeline?.version === 1, 'nested PTC timeline_tasks receipt meta')
    await waitForEvent(scene, ptcSession, event => event.type === 'turn/end', 'PTC timeline turn end')
    await clickCell(client, 'Activity', 'expand PTC Activity', 2)
    await waitForText(client, '0.00% → 50.00%', 'nested PTC receipt delta header')
    await clickCell(client, '0.00% → 50.00%', 'expand nested PTC receipt', 2)
    await waitForFrame(
      client,
      frame => frame.includes('Nested PTC task'),
      'nested PTC receipt rendered',
    )
    for (const preset of ['compact', 'focus', 'full'] as const) {
      await submitPrompt(client, `/display ${preset}`, `display ${preset}`)
      await waitForFrame(
        client,
        frame => frame.includes('Nested PTC task') || frame.includes('0.00% → 50.00%'),
        `nested PTC receipt visible in ${preset}`,
      )
    }
    await submitPrompt(client, '/preset default standard', 'restore standard preset')
    await waitForText(client, 'default preset set: standard', 'standard preset restored')

    // 44-column narrow safety with official /timeline opening an empty overlay.
    const narrowDirs = clientDirectories(scene, 'timeline-narrow')
    narrow = await scene.startClient({
      label: 'timeline-narrow', home: narrowDirs.home, cwd: narrowDirs.cwd, cols: 44, rows: 14,
    })
    await openEmptySession(scene, narrow, 'narrow Timeline')
    await submitPrompt(narrow, '/timeline', 'narrow bare /timeline command')
    const narrowFrame = await waitForFrame(
      narrow,
      frame => frame.includes('Timeline') && frame.includes('[Tasks]'),
      '44-column official /timeline overlay',
    )
    for (const line of narrowFrame.split('\n')) {
      expect(visibleWidth(stripTerminalSequences(line)), `44-column frame line must not exceed 44 cells: ${JSON.stringify(line)}`).toBeLessThanOrEqual(44)
    }
    await narrow.press('Ctrl+T')
    await waitForTextGone(narrow, '[Tasks]', 'Ctrl+T closes empty-tree Timeline overlay')
    await narrow.exitGracefully()
    narrow = undefined
    await client.exitGracefully()
    client = undefined
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
}, 900_000)
