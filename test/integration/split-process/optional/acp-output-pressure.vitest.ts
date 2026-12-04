/**
 * Split-process optional anchor: real ACP output pressure.
 *
 * One real packed Host carries the fixed near-ceiling output workload. The
 * cases stop the single real reader, physically close a carrier during an
 * official Store read, and overflow one tool frame, while a healthy SDK View
 * and the real TUI keep completing their own business on the same Host.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk'
import sharp from 'sharp'
import { expect, test } from 'vitest'

import { waitForFrame } from '../../../support/split-process-skills-ui.ts'
import {
  createSplitProcessScene,
  observeComposer,
  type AcpCarrier,
  type QualificationClientHandle,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { SplitAcpViewClient } from '../../../support/split-acp-view-client.ts'

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  waitForC1WorkEvent(
    root: string,
    predicate: (event: WorkEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<WorkEvent>
}

const CONTENT_UPDATE_KINDS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'user_message_chunk'])
const READ_ONLY_PROJECTION_KINDS = new Set([
  'plan', 'plan_update', 'plan_removed', 'session_info_update', 'usage_update',
  'compaction_update', 'subagent_update', 'session_message', 'notice',
  'available_commands_update', 'config_option_update',
])
const IMAGE_LIMITS = Object.freeze({
  maxImageBytes: 4 * 1024 * 1024,
  maxImagesPerMessage: 1,
  maxMessageImageBytes: 512 * 1024,
})
const DERIVED_FRAME_BUDGET = Math.max(
  256 * 1024,
  IMAGE_LIMITS.maxImagesPerMessage * (4 * Math.ceil(IMAGE_LIMITS.maxImageBytes / 3))
    + IMAGE_LIMITS.maxImagesPerMessage * 65_536
    + 4_096
    + 1024 * 1024,
)
const CAPTURE_BOUND_BYTES = 1024 * 1024

interface PressureDecodedRecord {
  method?: string
  sessionId?: string
  sessionUpdate?: string
  contentType?: string
}

function pressureDecodedRecord(message: Record<string, any>): PressureDecodedRecord {
  return {
    ...(typeof message.method === 'string' ? { method: message.method } : {}),
    ...(typeof message.params?.sessionId === 'string' ? { sessionId: message.params.sessionId } : {}),
    ...(typeof message.params?.update?.sessionUpdate === 'string'
      ? { sessionUpdate: message.params.update.sessionUpdate } : {}),
    ...(typeof message.params?.update?.content?.type === 'string'
      ? { contentType: message.params.update.content.type } : {}),
  }
}

function hash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: Record<string, any>) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: Record<string, any>) => String(block.text))
    .join('')
}

function userText(event: SessionEvent | undefined): string {
  return contentText(event?.data?.content)
}

async function nearCeilingPng(seed: number): Promise<Buffer> {
  const pixels = Buffer.alloc(1080 * 1080 * 3)
  let state = seed >>> 0
  for (let index = 0; index < pixels.length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    pixels[index] = state >>> 24
  }
  return await sharp(pixels, { raw: { width: 1080, height: 1080, channels: 3 } })
    .png({ compressionLevel: 1 }).toBuffer()
}


/** Wait for one stable painted composer seat before the graceful exit gesture. */
async function waitForComposerSeat(client: SplitProcessClient, label: string, timeoutMs = 15_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text().catch(() => '')
    if (observeComposer(frame).kind !== 'ambiguous') return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the composer seat stayed ambiguous for ${String(timeoutMs)}ms`)
    }
    await sleep(50)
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

async function enableAcp(scene: SplitProcessScene): Promise<QualificationClientHandle> {
  const peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
  expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled').toMatchObject({
    ok: true,
    status: 'enabled',
  })
  return peer
}

async function openView(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  label: string,
  options: {
    observeFrameBytes?: (bytes: number) => void
    beforeReadChunk?: () => Promise<void>
    observeIncoming?: (message: Record<string, any>) => void
  } = {},
): Promise<{ carrier: AcpCarrier; view: SplitAcpViewClient }> {
  const carrier = await scene.openAcpRaw(host)
  const view = new SplitAcpViewClient(carrier, { name: label, ...options })
  try {
    const initialized = await view.initialize()
    expect(initialized.protocolVersion, `${label}: ACP v1`).toBe(1)
    return { carrier, view }
  } catch (error) {
    const cleanupErrors: Error[] = []
    try { await view.close() } catch (cleanupError) { cleanupErrors.push(cleanupError as Error) }
    try { await carrier.close() } catch (cleanupError) { cleanupErrors.push(cleanupError as Error) }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], `${label}: ACP initialization and local cleanup failed`)
    }
    throw error
  }
}

interface Flight {
  readonly start: number
  readonly fromUpdates: number
  readonly requestId: string
  readonly messageId: string
  readonly turn: number
  readonly pending: Promise<{ ok: true; value: Record<string, any> } | { ok: false; error: unknown }>
}

async function startPrompt(
  scene: SplitProcessScene,
  view: SplitAcpViewClient,
  sessionId: string,
  text: string,
  label: string,
): Promise<Flight> {
  const start = scene.sessionEvents(sessionId)?.length ?? 0
  const fromUpdates = view.updates().length
  const pending = view.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text }],
  }).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
  const inserted = await scene.waitForSessionEvent(sessionId, start, event => event.type === 'agent/inbox/spliced'
    && Array.isArray(event.data?.inserted)
    && event.data.inserted.some((message: Record<string, any>) => message?.source?.kind === 'user'
      && userText({ data: message }) === text), `${label}: authored insertion`)
  const admitted = (inserted.data!.inserted as Record<string, any>[])
    .find(message => message.source?.kind === 'user' && userText({ data: message }) === text)!
  expect(typeof admitted.source?.rpcId, `${label}: request id`).toBe('string')
  const durable = await scene.waitForSessionEvent(sessionId, start,
    event => event.type === 'user/message' && event.data?.source?.rpcId === admitted.source.rpcId,
    `${label}: durable user/message`)
  expect(durable.data?.id, `${label}: the committed message is the exact inserted occurrence`).toBe(admitted.id)
  expect(durable.data?.source?.kind, `${label}: the committed source is the authored user`).toBe('user')
  expect(durable.data?.source?.rpcId, `${label}: the committed rpc id is the inserted rpc id`).toBe(admitted.source.rpcId)
  const events = scene.sessionEvents(sessionId) ?? []
  const userIndex = events.findIndex((event, index) => index >= start
    && event.type === 'user/message' && event.data?.id === admitted.id)
  const turnStart = events.slice(start, userIndex).findLast(event => event.type === 'turn/start')
  expect(turnStart, `${label}: real claiming turn`).toBeDefined()
  return {
    start,
    fromUpdates,
    requestId: String(admitted.source.rpcId),
    messageId: String(durable.data!.id),
    turn: Number(turnStart!.data?.turn),
    pending,
  }
}

async function waitForTurnEnd(scene: SplitProcessScene, sessionId: string, flight: Flight, label: string): Promise<SessionEvent> {
  return await scene.waitForSessionEvent(sessionId, flight.start, event => event.type === 'turn/end'
    && event.data?.turn === flight.turn, `${label}: turn/end`)
}

async function waitForHostRecordAfter(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  fromIndex: number,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 180_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const record = (await scene.entryRecords(host)).slice(fromIndex).find(predicate)
    if (record !== undefined) return record
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching Host record within ${String(timeoutMs)}ms`)
    }
    await sleep(25)
  }
}

function contentUpdatesFrom(view: SplitAcpViewClient, sessionId: string, from: number): readonly { update: Record<string, any> }[] {
  return view.updates().slice(from)
    .filter(update => update.sessionId === sessionId && CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
}

function assertCleanTextFlight(
  view: SplitAcpViewClient,
  sessionId: string,
  from: number,
  committed: string,
  label: string,
): void {
  const fullWindow = view.updates().slice(from)
  expect(fullWindow.every(update => update.sessionId === sessionId),
    `${label}: every update in the fresh window belongs to the exact Session`).toBe(true)
  const updates = fullWindow.filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
  expect(updates.length, `${label}: at least one content update`).toBeGreaterThan(0)
  for (const update of updates) {
    expect(update.update.sessionUpdate, `${label}: only agent message chunks`).toBe('agent_message_chunk')
    expect(update.update.content?.type, `${label}: only text content`).toBe('text')
    expect(typeof update.update.messageId, `${label}: attempt message id is a string`).toBe('string')
    expect(String(update.update.messageId).length, `${label}: attempt message id is nonempty`).toBeGreaterThan(0)
  }
  const ids = new Set(updates.map(update => update.update.messageId))
  expect(ids.size, `${label}: one stable attempt message id`).toBe(1)
  expect(updates.map(update => String(update.update.content.text)).join(''), `${label}: canonical text bytes`)
    .toBe(committed)
}

async function resumeBounded(
  view: SplitAcpViewClient,
  sessionId: string,
  cwd: string,
  label: string,
  timeoutMs = 60_000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    try {
      const response = await view.request(acp.methods.agent.session.resume, { sessionId, cwd, mcpServers: [] })
      expect(response, `${label}: resume returns a real attach object`).not.toBeNull()
      expect(Array.isArray(response), `${label}: resume is never an array`).toBe(false)
      return
    } catch (error) {
      const data = (error as { data?: Record<string, any> } | undefined)?.data
      if (data?.code !== 'LOCAL_ACP_VIEW_ALREADY_ATTACHED') throw error
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`${label}: the previous View claim never released within ${String(timeoutMs)}ms`)
      }
      await sleep(50)
    }
  }
}

// The slow-reader drain, late Store read and over-budget frame are qualified on
// real Linux only; Darwin is not a substitute for this journey (the other
// business files own their Darwin runs).
test.skipIf(process.platform !== 'linux')('real ACP output pressure closes only the affected connection, keeps the sibling and TUI, and recovers real claims', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let tui: SplitProcessClient | undefined
  let peer: QualificationClientHandle | undefined
  const carriers: AcpCarrier[] = []
  const views: SplitAcpViewClient[] = []
  let host: SplitProcessHostHandle | undefined
  let readHoldArmed = false
  let holdReads = false
  let releaseReadGate: (() => void) | undefined
  let readGate: Promise<void> | undefined
  let readArmPath: string | undefined
  let readReleasePath: string | undefined
  try {
    const imagesDir = join(scene.workDir, 'acp-output-images')
    mkdirSync(imagesDir, { recursive: true, mode: 0o700 })
    const mixedPng = await nearCeilingPng(0x51ed)
    const toolPng = await nearCeilingPng(0x9a37)
    for (const [label, png] of [['mixed', mixedPng], ['tool', toolPng]] as const) {
      expect(png.byteLength, `${label}: near-ceiling source image`).toBeGreaterThan(3 * 1024 * 1024)
      expect(png.byteLength, `${label}: under the Store object ceiling`).toBeLessThan(IMAGE_LIMITS.maxImageBytes)
      writeFileSync(join(imagesDir, `${label}.png`), png, { mode: 0o600 })
    }

    host = await scene.startHost({ scenario: 'acp-content-output' })
    const hostIdentity = { ...host.ready.localHost }
    const hostPid = Number(hostIdentity.hostPid)
    expect(host.workloadRoot, 'the Host publishes its workload root').toBeTypeOf('string')
    const workRoot = host.workloadRoot!
    readArmPath = join(workRoot, 'output-read.arm')
    readReleasePath = join(workRoot, 'output-read.release')
    const readArm = readArmPath
    const readRelease = readReleasePath
    for (const path of [readArm, readRelease]) rmSync(path, { force: true })
    peer = await enableAcp(scene)

    const mixedStored = await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4c-image-stored'
      && event.name === 'mixed.png' && event.pid === hostPid, 'official Store mixed image proof')
    const toolStored = await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4c-image-stored'
      && event.name === 'tool.png' && event.pid === hostPid, 'official Store tool image proof')

    // A real TUI Session T and a healthy SDK Session S.
    const dirs = clientDirectories(scene, 'acp-pressure-tui')
    tui = await scene.startClient({ label: 'acp-pressure-tui', ...dirs })
    await waitForFrame(tui, frame => frame.includes('❯'), 'pressure TUI composer')
    await tui.submit('/new')
    const tuiSurface = await tui.waitForSurfaceStatus(record => record.sessionOpen === true
      && typeof record.openSessionId === 'string' && record.surfaceMounted === true
      && record.transport === 'connected', 'pressure TUI Session')
    const tuiSession = String(tuiSurface.openSessionId)
    const tuiHeader = await scene.waitForHostSessionHeader(tuiSession, 'pressure TUI Session header')
    const tuiCwd = String((tuiHeader as Record<string, any>).cwd)

    const healthy = await openView(scene, host, 'acp-pressure-healthy')
    carriers.push(healthy.carrier)
    views.push(healthy.view)
    const sessionS = String((await healthy.view.request(acp.methods.agent.session.new, {
      cwd: ensureWorkspace(scene, 'acp-pressure-s'), mcpServers: [],
    })).sessionId)
    expect(sessionS, 'the healthy View owns its Session').not.toBe('')

    // ── P1: a stopped real reader drains only its own connection ────────────
    const victim = await openView(scene, host, 'acp-pressure-victim', {
      beforeReadChunk: async () => {
        if (!holdReads) return
        readGate ??= new Promise<void>(resolve => { releaseReadGate = resolve })
        await readGate
      },
    })
    carriers.push(victim.carrier)
    views.push(victim.view)
    const sessionV = String((await victim.view.request(acp.methods.agent.session.new, {
      cwd: ensureWorkspace(scene, 'acp-pressure-v'), mcpServers: [],
    })).sessionId)
    holdReads = true
    readHoldArmed = true
    const recordCut = (await scene.entryRecords(host)).length
    const victimStart = await startPrompt(scene, victim.view, sessionV, 'po4c:assistant-mixed:v1', 'slow reader prompt')
    const victimCommitted = await scene.waitForSessionEvent(sessionV, victimStart.start, event => event.type === 'assistant/message'
      && event.data?.turn === victimStart.turn && Array.isArray(event.data?.message?.content)
      && event.data.message.content.some((block: Record<string, any>) => block?.type === 'image'),
    'slow reader durable mixed commit')
    const victimImageRef = (victimCommitted.data!.message.content as Record<string, any>[])
      .find(block => block.type === 'image')!.attachment
    expect(victimImageRef.attachmentId, 'the slow reader commits the exact stored mixed image').toBe(mixedStored.attachmentId)

    const healthyMarker = 'po4c:health'
    const healthyFlight = await startPrompt(scene, healthy.view, sessionS, healthyMarker, 'healthy sibling prompt')
    const healthyEnd = await waitForTurnEnd(scene, sessionS, healthyFlight, 'healthy sibling prompt')
    expect(healthyEnd.data?.reason?.kind, 'the healthy sibling completes').toBe('completed')
    const healthyOutcome = await healthyFlight.pending
    expect(healthyOutcome.ok && healthyOutcome.value.stopReason, 'the healthy sibling end_turn').toBe('end_turn')
    const tuiHealth = `pressure-tui-health-${String(process.pid)}`
    const tuiStartIndex = scene.sessionEvents(tuiSession)?.length ?? 0
    await tui.submit(tuiHealth)
    const tuiHealthUser = await scene.waitForSessionEvent(tuiSession, tuiStartIndex, event => event.type === 'user/message'
      && userText(event) === tuiHealth, 'pressure TUI health prompt')
    const tuiEvents = scene.sessionEvents(tuiSession) ?? []
    const tuiUserIndex = tuiEvents.findIndex(event => event.type === 'user/message' && event.data?.id === tuiHealthUser.data!.id)
    const tuiTurn = Number(tuiEvents.slice(tuiStartIndex, tuiUserIndex).findLast(event => event.type === 'turn/start')?.data?.turn)
    await scene.waitForSessionEvent(tuiSession, tuiUserIndex, event => event.type === 'turn/end'
      && event.data?.turn === tuiTurn && event.data?.reason?.kind === 'completed', 'pressure TUI health turn end')

    const backpressure = await waitForHostRecordAfter(scene, host, recordCut,
      record => record.m4a0 === 'diag' && record.message === 'local-acp.error'
        && record.code === 'LOCAL_ACP_OUTPUT_BACKPRESSURE', 'real bounded drain diagnostic', 180_000)
    expect(backpressure.code, 'the Host classification is the drain class').toBe('LOCAL_ACP_OUTPUT_BACKPRESSURE')
    expect(backpressure.reason, 'the drain diagnostic carries no reply-debt reason').toBeUndefined()
    holdReads = false
    releaseReadGate?.()
    const victimTerminal = await victim.carrier.waitTerminal(120_000)
    expect(victimTerminal.kind, 'the slow reader sees its real socket terminal').toBe('socket-close')
    await victim.view.connection.closed.catch(() => undefined)
    const victimOutcome = await victimStart.pending
    expect(victimOutcome.ok, 'the stopped reader never gets a fabricated success stop').toBe(false)
    await scene.waitForSessionEvent(sessionV, victimStart.start, event => event.type === 'turn/end'
      && event.data?.turn === victimStart.turn, 'slow reader original turn terminal')
    const vRecovery = await openView(scene, host, 'acp-pressure-v-recovery')
    carriers.push(vRecovery.carrier)
    views.push(vRecovery.view)
    const vFrom = 0
    await resumeBounded(vRecovery.view, sessionV, ensureWorkspace(scene, 'acp-pressure-v'), 'slow reader recovery')
    const vHealth = await startPrompt(scene, vRecovery.view, sessionV, healthyMarker, 'slow reader clean health')
    const vEnd = await waitForTurnEnd(scene, sessionV, vHealth, 'slow reader clean health')
    expect(vEnd.data?.reason?.kind, 'slow reader recovery completes').toBe('completed')
    const vOutcome = await vHealth.pending
    expect(vOutcome.ok && vOutcome.value.stopReason, 'slow reader clean end_turn').toBe('end_turn')
    const vRollup = (vRecovery.view.updates(sessionV)).slice(vFrom)
    expect(vRollup.some(update => update.update?.sessionUpdate === 'agent_message_chunk'
      && update.update.content?.type === 'image'), 'the recovery View never sees the old image').toBe(false)
    assertCleanTextFlight(vRecovery.view, sessionV, vFrom,
      assistantTextOf(scene.sessionEvents(sessionV) ?? [], vHealth.turn), 'slow reader clean health')
    const vClose = await vRecovery.view.request(acp.methods.agent.session.close, { sessionId: sessionV })
    expect(vClose, 'the recovered slow-reader View detaches normally').toEqual({})
    await vRecovery.view.close()
    await vRecovery.carrier.close()
    const vTerminal = await vRecovery.carrier.waitTerminal(120_000)
    expect(vTerminal.kind, 'the recovered slow-reader carrier reaches its real terminal').toBe('socket-close')
    views.splice(views.indexOf(vRecovery.view), 1)
    carriers.splice(carriers.indexOf(vRecovery.carrier), 1)

    // ── P2: a physical EOF during an official Store read keeps the claim ────
    const q = await openView(scene, host, 'acp-pressure-late-read')
    carriers.push(q.carrier)
    views.push(q.view)
    await resumeBounded(q.view, tuiSession, tuiCwd, 'TUI Session attach')
    rmSync(readRelease, { force: true })
    writeFileSync(readArm, '', { mode: 0o600 })
    const lateStart = await startPrompt(scene, q.view, tuiSession, 'po4c:assistant-mixed:v1', 'late read prompt')
    const heldRead = await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4c-read-held'
      && event.attachmentId === mixedStored.attachmentId, 'held original Store read')
    expect(heldRead.attachmentId, 'the held read is the stored mixed image').toBe(mixedStored.attachmentId)
    const lateCommitted = await scene.waitForSessionEvent(tuiSession, lateStart.start, event => event.type === 'assistant/message'
      && event.data?.turn === lateStart.turn && Array.isArray(event.data?.message?.content)
      && event.data.message.content.some((block: Record<string, any>) => block?.type === 'image'),
    'late read durable committed turn')
    const lateRef = (lateCommitted.data!.message.content as Record<string, any>[]).find(block => block.type === 'image')!.attachment
    expect(lateRef.attachmentId, 'the committed turn owns the mixed image').toBe(mixedStored.attachmentId)
    const closeCut = (await scene.entryRecords(host)).length
    await q.carrier.close()
    await q.view.connection.closed.catch(() => undefined)
    const qTerminal = await q.carrier.waitTerminal(120_000)
    expect(qTerminal.kind, 'the physical EOF is a real socket terminal').toBe('socket-close')
    await waitForHostRecordAfter(scene, host, closeCut, record => record.m4a0 === 'diag'
      && record.message === 'local-acp.connection.close', 'Host processed the physical close')
    await q.view.connection.closed.catch(() => undefined)
    const qOutcome = await lateStart.pending
    expect(qOutcome.ok, 'the closed late-read View never reports a successful StopReason').toBe(false)
    const r = await openView(scene, host, 'acp-pressure-late-read-probe')
    carriers.push(r.carrier)
    views.push(r.view)
    let firstResumeCode: unknown
    try {
      await r.view.request(acp.methods.agent.session.resume, { sessionId: tuiSession, cwd: tuiCwd, mcpServers: [] })
    } catch (error) {
      firstResumeCode = (error as { data?: Record<string, any> }).data?.code
    }
    expect(firstResumeCode, 'the held Store read keeps the original claim fenced').toBe('LOCAL_ACP_VIEW_ALREADY_ATTACHED')
    writeFileSync(readRelease, 'release\n', { mode: 0o600 })
    const readReleased = await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4c-read-released'
      && event.attachmentId === mixedStored.attachmentId, 'real original Store read completion')
    expect(readReleased.bytes, 'the late read returns the real stored bytes').toBe(mixedStored.bytes)
    expect(readReleased.sha256, 'the late read returns the real stored digest').toBe(mixedStored.sha256)
    rmSync(readArm, { force: true })
    const lateEnd = await scene.waitForSessionEvent(tuiSession, lateStart.start, event => event.type === 'turn/end'
      && event.data?.turn === lateStart.turn, 'late read original turn terminal')
    expect(lateEnd.data?.reason?.kind, 'the original turn reaches its real terminal').toBe('completed')
    const rFrom = 0
    await resumeBounded(r.view, tuiSession, tuiCwd, 'late read claim recovery')
    const rHealth = await startPrompt(scene, r.view, tuiSession, healthyMarker, 'late read fresh health')
    const rEnd = await waitForTurnEnd(scene, tuiSession, rHealth, 'late read fresh health')
    expect(rEnd.data?.reason?.kind, 'the fresh View completes its own turn').toBe('completed')
    const rOutcome = await rHealth.pending
    expect(rOutcome.ok && rOutcome.value.stopReason, 'the fresh View end_turn').toBe('end_turn')
    const rContent = contentUpdatesFrom(r.view, tuiSession, rFrom)
    expect(rContent.some(update => update.update?.sessionUpdate === 'agent_message_chunk'
      && update.update.content?.type === 'image'), 'the fresh View never sees the late image').toBe(false)
    expect(rContent.some(update => update.update?.sessionUpdate === 'tool_call'), 'the fresh View sees no old request result')
      .toBe(false)
    assertCleanTextFlight(r.view, tuiSession, rFrom,
      assistantTextOf(scene.sessionEvents(tuiSession) ?? [], rHealth.turn), 'late read fresh health')
    await tui.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === tuiSession,
      'the TUI keeps its original Session')
    // Join the P2 recovery View before P3, so the overflow case does not add a
    // second live ACP connection.
    const rClose = await r.view.request(acp.methods.agent.session.close, { sessionId: tuiSession })
    expect(rClose, 'the late-read recovery View detaches normally').toEqual({})
    await r.view.close()
    await r.carrier.close()
    const rTerminal = await r.carrier.waitTerminal(120_000)
    expect(rTerminal.kind, 'the late-read recovery carrier reaches its real terminal').toBe('socket-close')
    views.splice(views.indexOf(r.view), 1)
    carriers.splice(carriers.indexOf(r.carrier), 1)

    // ── P3: one over-budget tool frame fails before any result byte ─────────
    const wIncoming: PressureDecodedRecord[] = []
    const w = await openView(scene, host, 'acp-pressure-overflow', {
      observeIncoming: message => wIncoming.push(pressureDecodedRecord(message)),
    })
    carriers.push(w.carrier)
    views.push(w.view)
    const sessionW = String((await w.view.request(acp.methods.agent.session.new, {
      cwd: ensureWorkspace(scene, 'acp-pressure-w'), mcpServers: [],
    })).sessionId)
    const overflowCut = (await scene.entryRecords(host)).length
    const overflow = await startPrompt(scene, w.view, sessionW, 'po4c:tool-two-images:v1', 'over-budget tool prompt')
    const overflowTurnEvents = await scene.waitForSessionEvent(sessionW, overflow.start, event => event.type === 'tool/result'
      && event.data?.turn === overflow.turn, 'over-budget durable tool/result')
    const overflowResult = overflowTurnEvents.data!.message
    const overflowRefs = (overflowResult.content as Record<string, any>[])
      .filter(block => block?.type === 'image')
      .map(block => block.attachment)
    expect(overflowRefs, 'two independently stored result images').toHaveLength(2)
    expect(overflowRefs[0]!.attachmentId, 'first overflow ref is the exact stored mixed image')
      .toBe(mixedStored.attachmentId)
    expect(Number(overflowRefs[0]!.bytes), 'first overflow ref keeps the stored byte size')
      .toBe(Number(mixedStored.bytes))
    expect(overflowRefs[1]!.attachmentId, 'second overflow ref is the exact stored tool image')
      .toBe(toolStored.attachmentId)
    expect(Number(overflowRefs[1]!.bytes), 'second overflow ref keeps the stored byte size')
      .toBe(Number(toolStored.bytes))
    expect(overflowRefs[0]!.attachmentId, 'first overflow ref is independent')
      .not.toBe(overflowRefs[1]!.attachmentId)
    const encodedTotal = overflowRefs.reduce((total: number, ref: Record<string, any>) =>
      total + 4 * Math.ceil(Number(ref.bytes) / 3), 0)
    expect(encodedTotal, 'the committed two-image result exceeds the derived allowance')
      .toBeGreaterThan(DERIVED_FRAME_BUDGET)
    const overflowRecord = await waitForHostRecordAfter(scene, host, overflowCut,
      record => record.m4a0 === 'diag' && record.message === 'local-acp.error'
        && record.code === 'LOCAL_ACP_OUTPUT_FRAME_TOO_LARGE', 'over-budget frame classification')
    expect(overflowRecord.code, 'the real Host classification').toBe('LOCAL_ACP_OUTPUT_FRAME_TOO_LARGE')
    const wTerminal = await w.carrier.waitTerminal(120_000)
    expect(wTerminal.kind, 'only the overflow connection terminates').toBe('socket-close')
    await w.view.connection.closed.catch(() => undefined)
    const wOutcome = await overflow.pending
    expect(wOutcome.ok, 'the overflow connection is never given a successful StopReason').toBe(false)
    const wFullWindow = w.view.updates().slice(overflow.fromUpdates)
    expect(wFullWindow.every(update => update.sessionId === sessionW),
      'every typed overflow update belongs to the exact victim Session').toBe(true)
    const wContent = wFullWindow.filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
    for (const update of wContent) {
      expect(update.update.sessionUpdate, 'only the already-delivered tool start or a read-only projection is allowed')
        .toBe('tool_call')
    }
    expect(wContent.some(update => update.update.content?.type === 'image'),
      'the over-budget frame delivers no image').toBe(false)
    const decodedUpdates = wIncoming.filter(record => typeof record.method === 'string')
    expect(decodedUpdates.every(record => record.method === acp.methods.client.session.update),
      'no unexpected reverse/private method crossed the overflow connection').toBe(true)
    expect(decodedUpdates.every(record => record.sessionId === sessionW),
      'every decoded overflow update belongs to the exact victim Session').toBe(true)
    expect(decodedUpdates.some(record => record.sessionUpdate === 'tool_call_update'),
      'no result update crossed the overflow connection').toBe(false)
    expect(decodedUpdates.some(record => record.contentType === 'image'),
      'no decoded image crossed the overflow connection').toBe(false)
    for (const record of decodedUpdates) {
      expect(record.sessionUpdate === 'tool_call' || READ_ONLY_PROJECTION_KINDS.has(String(record.sessionUpdate)),
      'the raw decoded overflow window carries only the delivered tool start and read-only projections').toBe(true)
    }
    const wireFacts = await w.carrier.facts()
    expect(wireFacts.wire.complete, 'every consumed byte formed a complete frame').toBe(true)
    expect(wireFacts.wire.valid, 'the consumed prefix is valid NDJSON/JSON-RPC').toBe(true)
    expect(wireFacts.wire.frames, 'the connection consumed real frames before the overflow').toBeGreaterThan(0)
    expect(wireFacts.wire.bytes, 'the consumed bytes stay under the bounded capture').toBeLessThan(CAPTURE_BOUND_BYTES)
    const wEnd = await waitForTurnEnd(scene, sessionW, overflow, 'over-budget original turn')
    expect(['completed', 'aborted'], 'the Host turn reaches its real terminal, never a fabricated success')
      .toContain(wEnd.data?.reason?.kind)
    const wRecovery = await openView(scene, host, 'acp-pressure-overflow-recovery')
    carriers.push(wRecovery.carrier)
    views.push(wRecovery.view)
    await resumeBounded(wRecovery.view, sessionW, ensureWorkspace(scene, 'acp-pressure-w'), 'overflow claim recovery')

    // ── Shared final positive control: the healthy sibling and TUI survive ──
    const finalHealthy = await startPrompt(scene, healthy.view, sessionS, healthyMarker, 'final healthy prompt')
    const finalHealthyEnd = await waitForTurnEnd(scene, sessionS, finalHealthy, 'final healthy prompt')
    expect(finalHealthyEnd.data?.reason?.kind, 'the healthy View completes after overflow').toBe('completed')
    const finalHealthyOutcome = await finalHealthy.pending
    expect(finalHealthyOutcome.ok && finalHealthyOutcome.value.stopReason, 'final healthy end_turn').toBe('end_turn')
    const finalTuiText = `pressure-final-tui-${String(process.pid)}`
    const finalTuiStart = scene.sessionEvents(tuiSession)?.length ?? 0
    await tui.submit(finalTuiText)
    const finalTuiUser = await scene.waitForSessionEvent(tuiSession, finalTuiStart, event => event.type === 'user/message'
      && userText(event) === finalTuiText, 'final TUI prompt')
    const finalTuiEvents = scene.sessionEvents(tuiSession) ?? []
    const finalTuiUserIndex = finalTuiEvents.findIndex(event => event.type === 'user/message'
      && event.data?.id === finalTuiUser.data!.id)
    const finalTuiTurn = Number(finalTuiEvents.slice(finalTuiStart, finalTuiUserIndex)
      .findLast(event => event.type === 'turn/start')?.data?.turn)
    await scene.waitForSessionEvent(tuiSession, finalTuiUserIndex, event => event.type === 'turn/end'
      && event.data?.turn === finalTuiTurn && event.data?.reason?.kind === 'completed', 'final TUI turn end')
    const finalStatus = await scene.hostStatus(host)
    expect(finalStatus.localHost?.hostPid, 'the Host process is unchanged').toBe(hostPid)
    expect(finalStatus.localHost?.instanceId, 'the Host instance is unchanged').toBe(hostIdentity.instanceId)
    await tui.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === tuiSession
      && record.surfaceMounted === true && record.transport === 'connected', 'the TUI keeps its Session after overflow')
  } catch (error) {
    primary = error
    throw error
  } finally {
    const cleanupErrors: Error[] = []
    const runCleanup = async (cleanupLabel: string, action: () => Promise<unknown>): Promise<void> => {
      try {
        await action()
      } catch (error) {
        cleanupErrors.push(new Error(`${cleanupLabel}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }))
      }
    }
    if (readHoldArmed) {
      holdReads = false
      releaseReadGate?.()
    }
    if (readArmPath !== undefined) {
      try {
        rmSync(readArmPath, { force: true })
      } catch (error) {
        cleanupErrors.push(new Error(`pressure read arm removal: ${error instanceof Error ? error.message : String(error)}`, { cause: error }))
      }
    }
    if (readReleasePath !== undefined) {
      try {
        writeFileSync(readReleasePath, 'release\n', { mode: 0o600 })
      } catch (error) {
        cleanupErrors.push(new Error(`pressure read release ${readReleasePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }))
      }
    }
    for (const currentView of [...views].reverse()) await runCleanup(`pressure View ${currentView.carrier.carrierId} close`, () => currentView.close())
    for (const currentCarrier of [...carriers].reverse()) await runCleanup(`pressure carrier ${currentCarrier.carrierId} close`, () => currentCarrier.close())
    const currentPeer = peer
    if (currentPeer !== undefined) await runCleanup('pressure peer finalize', () => scene.finishEntry(currentPeer))
    const currentTui = tui
    if (currentTui !== undefined && !currentTui.closed) {
      await runCleanup('pressure TUI composer readiness', () => waitForComposerSeat(currentTui, 'pressure TUI cleanup'))
      await runCleanup('pressure TUI graceful exit', () => currentTui.exitGracefully())
      await runCleanup('pressure TUI close', async () => {
        const exit = await currentTui.close()
        if (exit.code !== 0 || exit.signal !== null) throw new Error(`native exit ${JSON.stringify(exit)}`)
      })
    }
    await runCleanup('pressure Scene dispose', () => scene.dispose())
    if (primary !== undefined) {
      if (cleanupErrors.length > 0) {
        throw new AggregateError([primary, ...cleanupErrors], 'ACP pressure failure and cleanup failures')
      }
    } else if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'ACP pressure cleanup failures')
    }
  }
})

function ensureWorkspace(scene: SplitProcessScene, name: string): string {
  const dir = join(scene.workDir, name)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return realpathSync(dir)
}

function assistantTextOf(events: SessionEvent[], turn: number): string {
  return events
    .filter(event => event.type === 'assistant/message' && event.data?.turn === turn)
    .map(event => contentText(event.data?.message?.content))
    .join('')
}
