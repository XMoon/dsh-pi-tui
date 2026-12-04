/**
 * Split-process business anchor: real ACP committed content output.
 *
 * One real packed Host, one real TUI Client and one official ACP v1 SDK View
 * share Host authority. The controlled provider stores two independent
 * near-ceiling images through the official Attachment Store before the View
 * reads them, so every reported frame is decoded back to the exact stored
 * bytes and checked against the Host's own save/read proof, the derived
 * transport allowance and the durable committed turn.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk'
import sharp from 'sharp'
import { expect, test } from 'vitest'

import { composerDraft, waitForFrame } from '../../../support/split-process-skills-ui.ts'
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

const CONTENT_UPDATE_KINDS = new Set([
  'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'user_message_chunk',
])

/** Near-ceiling output capacity frozen by the ACP-C plan. */
const IMAGE_LIMITS = Object.freeze({
  maxImageBytes: 4 * 1024 * 1024,
  maxImagesPerMessage: 1,
  maxMessageImageBytes: 512 * 1024,
})
const LEGACY_FRAME_BYTES = 256 * 1024
const IMAGE_DIMENSION = 1080

function hash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: Record<string, any>) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: Record<string, any>) => String(block.text))
    .join('')
}

function assistantText(event: SessionEvent | undefined): string {
  return contentText(event?.data?.message?.content)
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

/** Create one deterministic high-entropy near-ceiling PNG. */
async function nearCeilingPng(seed: number): Promise<Buffer> {
  const pixels = Buffer.alloc(IMAGE_DIMENSION * IMAGE_DIMENSION * 3)
  let state = seed >>> 0
  for (let index = 0; index < pixels.length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    pixels[index] = state >>> 24
  }
  return await sharp(pixels, {
    raw: { width: IMAGE_DIMENSION, height: IMAGE_DIMENSION, channels: 3 },
  }).png({ compressionLevel: 1 }).toBuffer()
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
  options: { observeIncoming?: (message: Record<string, any>) => void; observeFrameBytes?: (bytes: number) => void } = {},
): Promise<{ carrier: AcpCarrier; view: SplitAcpViewClient; initialized: Record<string, any> }> {
  const carrier = await scene.openAcpRaw(host)
  const view = new SplitAcpViewClient(carrier, { name: label, ...options })
  try {
    const initialized = await view.initialize()
    expect(initialized.protocolVersion, `${label}: ACP v1`).toBe(1)
    return { carrier, view, initialized }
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

interface OutputDecodedRecord {
  readonly index: number
  readonly method?: string
  readonly responseId?: string | number
  readonly sessionId?: string
  readonly sessionUpdate?: string
  readonly messageId?: string
  readonly toolCallId?: string
  readonly contentType?: string
  readonly errored: boolean
}

function outputDecodedRecord(message: Record<string, any>, index: number): OutputDecodedRecord {
  const update = message.params?.update
  return {
    index,
    ...(typeof message.method === 'string' ? { method: message.method } : {}),
    ...(typeof message.id === 'string' || typeof message.id === 'number' ? { responseId: message.id } : {}),
    ...(typeof message.params?.sessionId === 'string' ? { sessionId: message.params.sessionId } : {}),
    ...(typeof update?.sessionUpdate === 'string' ? { sessionUpdate: update.sessionUpdate } : {}),
    ...(typeof update?.messageId === 'string' ? { messageId: update.messageId } : {}),
    ...(typeof update?.toolCallId === 'string' ? { toolCallId: update.toolCallId } : {}),
    ...(typeof update?.content?.type === 'string' ? { contentType: update.content.type } : {}),
    errored: message.error !== undefined,
  }
}

interface OutputRecorder {
  readonly view: SplitAcpViewClient
  readonly decoded: OutputDecodedRecord[]
  readonly frames: number[]
}

interface ReplyCut {
  readonly response: OutputDecodedRecord
  readonly responseIndex: number
  readonly typedCut: number
}

/**
 * Use the first actual decoded response after the request start as the reply
 * boundary. Notifications after that reply are excluded from the content
 * window even if they were decoded while waiting for durable JSONL.
 */
function replyCut(
  recorder: OutputRecorder,
  fromDecoded: number,
  fromUpdates: number,
  label: string,
): ReplyCut {
  const responseIndex = recorder.decoded.findIndex((record, index) => index >= fromDecoded
    && record.method === undefined
    && (typeof record.responseId === 'string' || typeof record.responseId === 'number'))
  expect(responseIndex, `${label}: the actual request reply was decoded`).toBeGreaterThanOrEqual(fromDecoded)
  const response = recorder.decoded[responseIndex]!
  const notifications = recorder.decoded.slice(fromDecoded, responseIndex)
    .filter(record => typeof record.method === 'string')
  expect(notifications.every(record => record.method === acp.methods.client.session.update),
    `${label}: only standard session updates precede the reply`).toBe(true)
  const typedCut = fromUpdates + notifications.length
  const typedPrefix = recorder.view.updates().slice(fromUpdates, typedCut)
  expect(typedPrefix.length, `${label}: the typed prefix reaches the reply boundary`).toBe(notifications.length)
  for (let index = 0; index < notifications.length; index += 1) {
    const decoded = notifications[index]!
    const typed = typedPrefix[index]!
    expect(typed.sessionId, `${label}: typed prefix Session agrees with the decoded prefix`)
      .toBe(decoded.sessionId)
    expect(typed.update.sessionUpdate, `${label}: typed prefix update kind agrees with the decoded prefix`)
      .toBe(decoded.sessionUpdate)
  }
  return { response, responseIndex, typedCut }
}

function decodedNotifications(recorder: OutputRecorder): OutputDecodedRecord[] {
  return recorder.decoded.filter(record => typeof record.method === 'string')
}

function typedUpdatesWindow(
  recorder: OutputRecorder,
  sessionId: string,
  from: number,
  to: number,
  label: string,
): readonly { ordinal: number; sessionId: string; update: Record<string, any> }[] {
  const window = recorder.view.updates().slice(from, to)
  for (const update of window) {
    expect(update.sessionId, `${label}: every update belongs to the exact Session`).toBe(sessionId)
  }
  return window
}

function frameForTypedUpdate(recorder: OutputRecorder, update: { update: Record<string, any> }, label: string): number {
  const typedIndex = recorder.view.updates().indexOf(update as never)
  expect(typedIndex, `${label}: typed update is part of the complete observation`).toBeGreaterThanOrEqual(0)
  const notification = decodedNotifications(recorder)[typedIndex]
  expect(notification, `${label}: decoded notification corresponds to the typed update`).toBeDefined()
  const frame = recorder.frames[notification!.index]
  expect(frame, `${label}: the corresponding frame was measured`).toBeTypeOf('number')
  return frame!
}

function assertDecodedTypedCorrespondence(recorder: OutputRecorder, sessionId: string, label: string): void {
  const typed = recorder.view.updates()
  const notifications = decodedNotifications(recorder)
  expect(notifications.length, `${label}: every typed update has one decoded notification`).toBe(typed.length)
  expect(recorder.frames.length, `${label}: every decoded message has one real inbound frame`).toBe(recorder.decoded.length)
  for (let index = 0; index < notifications.length; index += 1) {
    const decoded = notifications[index]!
    const update = typed[index]!
    expect(decoded.method, `${label}: only standard session updates crossed the connection`)
      .toBe(acp.methods.client.session.update)
    expect(decoded.sessionId, `${label}: decoded and typed Session identities agree`).toBe(update.sessionId)
    expect(update.sessionId, `${label}: the raw decoded Session is the expected Session`).toBe(sessionId)
    expect(decoded.sessionUpdate, `${label}: decoded and typed update kinds agree`)
      .toBe(update.update.sessionUpdate)
    if (typeof update.update.messageId === 'string') {
      expect(decoded.messageId, `${label}: decoded and typed message ids agree`).toBe(update.update.messageId)
    }
    if (typeof update.update.toolCallId === 'string') {
      expect(decoded.toolCallId, `${label}: decoded and typed tool call ids agree`).toBe(update.update.toolCallId)
    }
    if (typeof update.update.content?.type === 'string') {
      expect(decoded.contentType, `${label}: decoded and typed content types agree`).toBe(update.update.content.type)
    }
  }
}

function messageUserText(message: Record<string, any>): string {
  return contentText(message?.content)
}

interface PendingFlight {
  readonly start: number
  readonly fromUpdates: number
  readonly fromDecoded: number
  readonly requestId: string
  readonly message: Record<string, any>
  readonly turn: number
  readonly pending: Promise<{ ok: true; value: Record<string, any> } | { ok: false; error: unknown }>
}

async function beginPrompt(
  scene: SplitProcessScene,
  view: SplitAcpViewClient,
  sessionId: string,
  prompt: ReadonlyArray<Record<string, any>>,
  text: string,
  label: string,
  recorder: OutputRecorder,
): Promise<PendingFlight> {
  const start = scene.sessionEvents(sessionId)?.length ?? 0
  const fromUpdates = view.updates().length
  const fromDecoded = recorder.decoded.length
  const pending = view.request(acp.methods.agent.session.prompt, { sessionId, prompt })
    .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
  const inserted = await scene.waitForSessionEvent(sessionId, start, event => {
    if (event.type !== 'agent/inbox/spliced') return false
    const messages = event.data?.inserted
    return Array.isArray(messages) && messages.some((message: Record<string, any>) =>
      message?.source?.kind === 'user' && messageUserText(message) === text)
  }, `${label}: authored Inbox insertion`)
  const admitted = (inserted.data!.inserted as Record<string, any>[])
    .find(message => message.source?.kind === 'user' && messageUserText(message) === text)!
  expect(typeof admitted.source?.rpcId, `${label}: official source.rpcId`).toBe('string')
  const durable = await scene.waitForSessionEvent(sessionId, start,
    event => event.type === 'user/message' && event.data?.source?.rpcId === admitted.source.rpcId,
    `${label}: durable user/message`)
  expect(durable.data?.id, `${label}: the committed message is the exact inserted occurrence`).toBe(admitted.id)
  expect(durable.data?.source?.kind, `${label}: the committed source is the authored user`).toBe('user')
  expect(durable.data?.source?.rpcId, `${label}: the committed rpc id is the inserted rpc id`).toBe(admitted.source.rpcId)
  const events = scene.sessionEvents(sessionId) ?? []
  const userIndex = events.findIndex((event, index) => index >= start
    && event.type === 'user/message' && event.data?.id === admitted.id)
  expect(userIndex, `${label}: durable message is in the cut`).toBeGreaterThanOrEqual(start)
  const turnStart = events.slice(start, userIndex).findLast(event => event.type === 'turn/start')
  expect(turnStart, `${label}: a real turn/start claims the message`).toBeDefined()
  const turn = Number(turnStart!.data?.turn)
  expect(Number.isInteger(turn), `${label}: integer turn identity`).toBe(true)
  return {
    start,
    fromUpdates,
    fromDecoded,
    requestId: String(admitted.source.rpcId),
    message: durable.data!,
    turn,
    pending,
  }
}

interface CompletedSettlement {
  readonly response: Record<string, any>
  readonly end: SessionEvent
  readonly typedCut: number
}

async function finishCompletedPrompt(
  scene: SplitProcessScene,
  sessionId: string,
  flight: PendingFlight,
  label: string,
  recorder: OutputRecorder,
): Promise<CompletedSettlement> {
  const settled = await flight.pending
  const cut = replyCut(recorder, flight.fromDecoded, flight.fromUpdates, label)
  expect(settled.ok, `${label}: the SDK request outcome agrees with the actual reply`).toBe(!cut.response.errored)
  if (!settled.ok) throw settled.error
  expect(settled.value.stopReason, `${label}: SDK stop reason`).toBe('end_turn')
  const end = await scene.waitForSessionEvent(sessionId, flight.start,
    event => event.type === 'turn/end' && event.data?.turn === flight.turn, `${label}: turn/end`)
  expect(end.data?.reason?.kind, `${label}: real completed turn`).toBe('completed')
  return { response: settled.value, end, typedCut: cut.typedCut }
}

interface FailedSettlement {
  readonly error: unknown
  readonly end: SessionEvent
  readonly typedCut: number
}

async function finishFailedPrompt(
  scene: SplitProcessScene,
  sessionId: string,
  flight: PendingFlight,
  label: string,
  recorder: OutputRecorder,
): Promise<FailedSettlement> {
  const settled = await flight.pending
  const cut = replyCut(recorder, flight.fromDecoded, flight.fromUpdates, label)
  expect(settled.ok, `${label}: the ACP request fails closed`).toBe(false)
  expect(cut.response.errored, `${label}: the actual reply carries the error`).toBe(true)
  const end = await scene.waitForSessionEvent(sessionId, flight.start,
    event => event.type === 'turn/end' && event.data?.turn === flight.turn, `${label}: turn/end`)
  expect(end.data?.reason?.kind, `${label}: Host turn keeps its real terminal`).toBe('completed')
  return { error: (settled as { ok: false; error: unknown }).error, end, typedCut: cut.typedCut }
}

function contentUpdatesFrom(
  recorder: OutputRecorder,
  sessionId: string,
  from: number,
  to: number,
  label: string,
): readonly { ordinal: number; sessionId: string; update: Record<string, any> }[] {
  return typedUpdatesWindow(recorder, sessionId, from, to, label)
    .filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
}

function assertTextChunks(
  updates: readonly { update: Record<string, any> }[],
  committed: string,
  label: string,
): string {
  expect(updates.length, `${label}: at least one streamed text chunk`).toBeGreaterThan(0)
  for (const update of updates) {
    expect(update.update.sessionUpdate, `${label}: standard agent message chunk`).toBe('agent_message_chunk')
    expect(update.update.content?.type, `${label}: text content`).toBe('text')
    expect(typeof update.update.messageId, `${label}: ACP message id`).toBe('string')
    expect(String(update.update.messageId).length, `${label}: non-empty ACP message id`).toBeGreaterThan(0)
  }
  const ids = new Set(updates.map(update => update.update.messageId))
  expect(ids.size, `${label}: one stable attempt message id`).toBe(1)
  expect(updates.map(update => String(update.update.content.text)).join(''), `${label}: canonical text bytes`).toBe(committed)
  return String(updates[0]!.update.messageId)
}

function assertImageContent(content: Record<string, any>, ref: Record<string, any>, label: string): Buffer {
  expect(content?.type, `${label}: standard image content`).toBe('image')
  expect(typeof content.data, `${label}: image data`).toBe('string')
  const bytes = Buffer.from(content.data, 'base64')
  expect(content.data, `${label}: canonical Base64`).toBe(bytes.toString('base64'))
  expect(content.mimeType, `${label}: verified MIME`).toBe(ref.mediaType)
  expect(bytes.byteLength, `${label}: stored byte length`).toBe(ref.bytes)
  expect(hash(bytes), `${label}: stored digest`).toBe(String(ref.attachmentId).replace(/^sha256:/u, ''))
  return bytes
}

function assertResourceContent(content: Record<string, any>, expected: Record<string, any>, label: string): Buffer {
  expect(content?.type, `${label}: standard embedded resource`).toBe('resource')
  expect(typeof content.resource?.uri, `${label}: opaque URI`).toBe('string')
  expect(typeof content.resource?.blob, `${label}: canonical blob`).toBe('string')
  expect(Object.hasOwn(content.resource, 'mimeType'), `${label}: no guessed MIME`).toBe(false)
  const bytes = Buffer.from(content.resource.blob, 'base64')
  expect(content.resource.blob, `${label}: canonical Base64`).toBe(bytes.toString('base64'))
  expect(content.resource.uri, `${label}: exact digest and stored leaf name`)
    .toBe(`dsh-attachment://sha256/${expected.sha256}/${encodeURIComponent(expected.name)}`)
  expect(bytes.byteLength, `${label}: exact bytes`).toBe(expected.bytes)
  expect(hash(bytes), `${label}: exact digest`).toBe(expected.sha256)
  return bytes
}

function turnEventsOf(scene: SplitProcessScene, sessionId: string, turn: number): SessionEvent[] {
  return (scene.sessionEvents(sessionId) ?? []).filter(event => event.data?.turn === turn)
}

interface ContentOccurrence {
  readonly update: Record<string, any>
  readonly content: Record<string, any>
  readonly position: number
}

/** Flatten standard content blocks, including entries inside a tool result. */
function contentOccurrencesOf(updates: readonly { update: Record<string, any> }[]): ContentOccurrence[] {
  const occurrences: ContentOccurrence[] = []
  for (const entry of updates) {
    const update = entry.update
    if (update.content !== null && typeof update.content === 'object' && !Array.isArray(update.content)) {
      occurrences.push({ update, content: update.content, position: 0 })
      continue
    }
    if (Array.isArray(update.content)) {
      update.content.forEach((block: Record<string, any>, position: number) => {
        if (block?.content !== null && typeof block?.content === 'object') {
          occurrences.push({ update, content: block.content, position })
        }
      })
    }
  }
  return occurrences
}

test('real ACP Views project near-ceiling committed images, tool content and generic files without exceeding the derived frame budget', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let tui: SplitProcessClient | undefined
  let peer: QualificationClientHandle | undefined
  let carrier: AcpCarrier | undefined
  let view: SplitAcpViewClient | undefined
  try {
    const imagesDir = join(scene.workDir, 'acp-output-images')
    mkdirSync(imagesDir, { recursive: true, mode: 0o700 })
    const mixedPng = await nearCeilingPng(0x51ed)
    const toolPng = await nearCeilingPng(0x9a37)
    for (const [label, png] of [['mixed', mixedPng], ['tool', toolPng]] as const) {
      expect(png.byteLength, `${label}: near-ceiling source image`)
        .toBeGreaterThan(3 * 1024 * 1024)
      expect(png.byteLength, `${label}: under the Store object ceiling`)
        .toBeLessThan(IMAGE_LIMITS.maxImageBytes)
      writeFileSync(join(imagesDir, `${label}.png`), png, { mode: 0o600 })
    }

    const host = await scene.startHost({ scenario: 'acp-content-output' })
    const hostIdentity = { ...host.ready.localHost }
    const hostPid = Number(hostIdentity.hostPid)
    expect(hostIdentity.instanceId, 'real Host instance identity').toBeTypeOf('string')
    peer = await enableAcp(scene)

    // The TUI primes the shared Session through the real Client-local upload.
    const dirs = clientDirectories(scene, 'acp-output-tui')
    tui = await scene.startClient({ label: 'acp-output-tui', ...dirs })
    await waitForFrame(tui, frame => frame.includes('❯'), 'output TUI composer')
    await tui.submit('/new')
    const surface = await tui.waitForSurfaceStatus(record => record.sessionOpen === true
      && typeof record.openSessionId === 'string' && record.surfaceMounted === true
      && record.transport === 'connected', 'output TUI Session')
    const sessionId = String(surface.openSessionId)
    const header = await scene.waitForHostSessionHeader(sessionId, 'output Session header')
    const headerCwd = String((header as Record<string, any>).cwd)

    const tuiBytes = Buffer.alloc(70 * 1024 + 13)
    for (let index = 0; index < tuiBytes.length; index += 1) tuiBytes[index] = (index * 29 + 7) % 256
    const tuiPath = join(scene.workDir, 't.bin')
    writeFileSync(tuiPath, tuiBytes, { mode: 0o600 })
    const tuiMarker = `acp-output-tui-${String(process.pid)}`
    await waitForFrame(tui, frame => frame.includes('❯'), 'output TUI composer ready')
    const attachDraft = `/attach ${JSON.stringify(tuiPath)}`
    await tui.type(attachDraft)
    await waitForFrame(tui, frame => composerDraft(frame) === attachDraft,
      'output TUI typed attach command', 60_000)
    await tui.press('Enter')
    await waitForFrame(tui, frame => /\[file #\d+ \([^)]+\)\]/u.test(composerDraft(frame) ?? ''),
      'output TUI staged the Client-local file', 60_000)
    await tui.type(` ${tuiMarker}`)
    await waitForFrame(tui, frame => (composerDraft(frame) ?? '').includes(tuiMarker),
      'output TUI marker draft', 60_000)
    await tui.press('Enter')
    const primeStart = 0
    const primeUser = await scene.waitForSessionEvent(sessionId, primeStart, event => event.type === 'user/message'
      && event.data?.source?.kind === 'user'
      && contentText(event.data?.content).includes(tuiMarker)
      && Array.isArray(event.data?.content)
      && event.data.content.some((block: Record<string, any>) => block?.type === 'file'), 'output TUI durable file prompt')
    const primeFile = (primeUser.data!.content as Record<string, any>[])
      .find(block => block?.type === 'file')!.attachment
    const primeDigest = hash(tuiBytes)
    expect(primeFile.attachmentId, 'TUI file durable digest').toBe(`sha256:${primeDigest}`)
    expect(primeFile.bytes, 'TUI file durable bytes').toBe(tuiBytes.byteLength)
    const primeEvents = scene.sessionEvents(sessionId) ?? []
    const primeUserIndex = primeEvents.findIndex(event => event.type === 'user/message' && event.data?.id === primeUser.data!.id)
    const primeTurn = Number(primeEvents.slice(0, primeUserIndex).findLast(event => event.type === 'turn/start')?.data?.turn)
    await scene.waitForSessionEvent(sessionId, primeUserIndex, event => event.type === 'turn/end'
      && event.data?.turn === primeTurn && event.data?.reason?.kind === 'completed', 'output TUI prime turn completed')
    const primed = {
      messageId: String(primeUser.data!.id),
      turn: primeTurn,
      attachmentId: String(primeFile.attachmentId),
      name: String(primeFile.name),
      bytes: Number(primeFile.bytes),
      sha256: primeDigest,
    }

    const frames: number[] = []
    const decoded: OutputDecodedRecord[] = []
    const opened = await openView(scene, host, 'acp-output-view', {
      observeFrameBytes: bytes => frames.push(bytes),
      observeIncoming: message => decoded.push(outputDecodedRecord(message, decoded.length)),
    })
    carrier = opened.carrier
    view = opened.view
    const recorder: OutputRecorder = { view, decoded, frames }
    const initialized = opened.initialized
    expect(initialized.agentCapabilities?.promptCapabilities?.image,
      'the output route advertises no image prompt input').toBe(false)
    expect(initialized.agentCapabilities?.promptCapabilities?.embeddedContext,
      'the real file seam is advertised').toBe(true)
    const resumed = await view.request(acp.methods.agent.session.resume, {
      sessionId, cwd: headerCwd, mcpServers: [],
    })
    expect(resumed, 'resume returns a real attach object').not.toBeNull()
    expect(Array.isArray(resumed), 'resume is never an array').toBe(false)
    const resumeWindow = view.updates()
    for (const update of resumeWindow) {
      expect(update.sessionId, 'resume output belongs to the exact Session').toBe(sessionId)
    }
    expect(resumeWindow.filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate))),
      'resume replays no content history').toHaveLength(0)

    const derivedBudget = Math.max(
      LEGACY_FRAME_BYTES,
      IMAGE_LIMITS.maxImagesPerMessage * (4 * Math.ceil(IMAGE_LIMITS.maxImageBytes / 3))
        + IMAGE_LIMITS.maxImagesPerMessage * 65_536
        + 4_096
        + 1024 * 1024,
    )
    expect(derivedBudget, 'the plan-derived frame allowance').toBe(6_710_616)

    const mixedStored = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'po4c-image-stored'
      && event.name === 'mixed.png' && event.pid === hostPid, 'official Store mixed image proof')
    const toolStored = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'po4c-image-stored'
      && event.name === 'tool.png' && event.pid === hostPid, 'official Store tool image proof')
    const limits = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'po4c-image-limits'
      && event.pid === hostPid, 'effective official limits')
    expect(limits.maxImageBytes, 'Store object ceiling').toBe(IMAGE_LIMITS.maxImageBytes)
    expect(limits.maxImagesPerMessage, 'per-event image count').toBe(IMAGE_LIMITS.maxImagesPerMessage)
    expect(limits.maxMessageImageBytes, 'prompt batch limit stays independent').toBe(IMAGE_LIMITS.maxMessageImageBytes)

    // ── O1: committed assistant text/image/text and tool text/image/text ─────
    const mixedText = 'po4c:assistant-mixed:v1'
    const mixedFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: mixedText }], mixedText, 'mixed output', recorder)
    const mixedSettled = await finishCompletedPrompt(scene, sessionId, mixedFlight, 'mixed output', recorder)
    const mixedWindow = contentUpdatesFrom(recorder, sessionId, mixedFlight.fromUpdates, mixedSettled.typedCut, 'mixed output')
    const mixedEvents = turnEventsOf(scene, sessionId, mixedFlight.turn)
    const mixedMessages = mixedEvents.filter(event => event.type === 'assistant/message'
      && Array.isArray(event.data?.message?.content)
      && event.data.message.content.some((block: Record<string, any>) => block?.type !== 'tool-call'))
    expect(mixedMessages, 'one committed assistant message').toHaveLength(1)
    const mixedCommitted = mixedMessages[0]!.data!.message
    expect(mixedCommitted.content.map((block: Record<string, any>) => block.type), 'committed block order')
      .toEqual(['text', 'image', 'text'])
    const mixedRef = mixedCommitted.content[1].attachment
    expect(mixedRef.attachmentId, 'mixed image is the Store object').toBe(mixedStored.attachmentId)
    expect(Number(mixedRef.bytes), 'near-ceiling stored mixed bytes').toBeGreaterThan(3 * 1024 * 1024)
    expect(Number(mixedRef.bytes), 'stored mixed bytes under the object ceiling').toBeLessThan(IMAGE_LIMITS.maxImageBytes)
    expect(Number(mixedRef.bytes), 'stored mixed bytes exceed the prompt batch limit')
      .toBeGreaterThan(IMAGE_LIMITS.maxMessageImageBytes)
    const mixedCanonical = contentText(mixedCommitted.content)
    const mixedTextChunks = mixedWindow.filter(update => update.update.content?.type === 'text')
    const mixedImageChunks = mixedWindow.filter(update => update.update.content?.type === 'image')
    expect(mixedTextChunks.length, 'the streamed text is present').toBeGreaterThan(0)
    expect(mixedWindow.every(update => update.update.sessionUpdate === 'agent_message_chunk'
      && (update.update.content?.type === 'text' || update.update.content?.type === 'image')),
    'only standard text/image agent message chunks').toBe(true)
    expect(mixedImageChunks, 'the durable image is delivered exactly once').toHaveLength(1)
    expect(mixedWindow.at(-1), 'the never-streamed image is appended after the text').toBe(mixedImageChunks[0])
    assertTextChunks(mixedTextChunks, mixedCanonical, 'mixed output')
    const mixedAttemptId = String(mixedTextChunks[0]!.update.messageId)
    expect(mixedImageChunks[0]!.update.messageId, 'the image shares the attempt message id').toBe(mixedAttemptId)
    const mixedBytes = assertImageContent(mixedImageChunks[0]!.update.content, mixedRef, 'mixed output image')
    expect(hash(mixedBytes), 'wire bytes equal the Store proof').toBe(mixedStored.sha256)
    expect(mixedStored.bytes, 'Store proof equals wire bytes').toBe(mixedBytes.byteLength)
    expect(JSON.stringify(scene.sessionEvents(sessionId) ?? []).includes(mixedPng.toString('base64')),
      'durable history contains no inline Base64').toBe(false)
    const mixedImageFrame = frameForTypedUpdate(recorder, mixedImageChunks[0]!, 'mixed output image')
    expect(mixedImageFrame, 'mixed image frame above the legacy cap').toBeGreaterThan(LEGACY_FRAME_BYTES)
    expect(mixedImageFrame, 'mixed image frame within the derived allowance').toBeLessThanOrEqual(derivedBudget)

    const toolText = 'po4c:tool-content:v1'
    const toolFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: toolText }], toolText, 'tool output', recorder)
    const toolSettled = await finishCompletedPrompt(scene, sessionId, toolFlight, 'tool output', recorder)
    const toolWindow = contentUpdatesFrom(recorder, sessionId, toolFlight.fromUpdates, toolSettled.typedCut, 'tool output')
    const toolEvents = turnEventsOf(scene, sessionId, toolFlight.turn)
    const toolCallEvent = toolEvents.find(event => event.type === 'tool/call')
    const toolResultEvent = toolEvents.find(event => event.type === 'tool/result')
    expect(toolCallEvent, 'one committed tool/call').toBeDefined()
    expect(toolResultEvent, 'one committed tool/result').toBeDefined()
    const toolCall = toolCallEvent!.data!
    const toolResult = toolResultEvent!.data!.message
    expect(toolResult.isError, 'real successful tool result').toBe(false)
    expect(toolResult.toolCallId, 'exact tool call attribution').toBe(toolCall.callId)
    expect(toolResult.content.map((block: Record<string, any>) => block.type), 'committed tool content order')
      .toEqual(['text', 'image', 'text'])
    const toolRef = toolResult.content[1].attachment
    expect(toolRef.attachmentId, 'tool image is an independent Store object').toBe(toolStored.attachmentId)
    expect(toolRef.attachmentId, 'mixed and tool images are distinct').not.toBe(mixedRef.attachmentId)
    expect(Number(toolRef.bytes), 'near-ceiling stored tool bytes').toBeGreaterThan(3 * 1024 * 1024)
    expect(Number(toolRef.bytes), 'stored tool bytes under the object ceiling').toBeLessThan(IMAGE_LIMITS.maxImageBytes)
    expect(toolWindow.length, 'one tool start, one complete result and the final answer').toBeGreaterThanOrEqual(3)
    expect(toolWindow[0]!.update.sessionUpdate, 'tool start sequence').toBe('tool_call')
    expect(toolWindow[1]!.update.sessionUpdate, 'tool result sequence').toBe('tool_call_update')
    expect(toolWindow.slice(2).every(update => update.update.sessionUpdate === 'agent_message_chunk'),
      'all remaining tool-turn updates are standard assistant chunks').toBe(true)
    const startUpdate = toolWindow[0]!.update
    expect(startUpdate.toolCallId, 'start carries the committed call id').toBe(toolCall.callId)
    expect(startUpdate.title, 'start carries the committed tool name').toBe(toolCall.name)
    expect(startUpdate.status, 'start status').toBe('in_progress')
    const resultUpdate = toolWindow[1]!.update
    expect(resultUpdate.toolCallId, 'result carries the committed call id').toBe(toolCall.callId)
    expect(resultUpdate.status, 'result status from the official success').toBe('completed')
    expect(resultUpdate.content, 'one complete ordered tool update').toHaveLength(3)
    expect(resultUpdate.content[0], 'leading tool text bytes').toEqual({ type: 'content', content: toolResult.content[0] })
    expect(resultUpdate.content[2], 'trailing tool text bytes').toEqual({ type: 'content', content: toolResult.content[2] })
    const toolBytes = assertImageContent(resultUpdate.content[1].content, toolRef, 'tool output image')
    expect(hash(toolBytes), 'tool wire bytes equal the Store proof').toBe(toolStored.sha256)
    const finalToolMessage = toolEvents.filter(event => event.type === 'assistant/message').at(-1)
    const toolAnswer = assistantText(finalToolMessage)
    const toolAnswerChunks = toolWindow.slice(2)
    assertTextChunks(toolAnswerChunks, toolAnswer, 'tool answer')
    const toolResultFrame = frameForTypedUpdate(recorder, toolWindow[1]!, 'tool result update')
    expect(toolResultFrame, 'tool result frame above the legacy cap').toBeGreaterThan(LEGACY_FRAME_BYTES)
    expect(toolResultFrame, 'tool result frame within the derived allowance').toBeLessThanOrEqual(derivedBudget)

    // ── O2: image-only and a real failed tool are independent semantics ─────
    const onlyText = 'po4c:assistant-image-only:v1'
    const onlyFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: onlyText }], onlyText, 'image-only output', recorder)
    const onlySettled = await finishCompletedPrompt(scene, sessionId, onlyFlight, 'image-only output', recorder)
    const onlyEvents = turnEventsOf(scene, sessionId, onlyFlight.turn)
    const onlyMessages = onlyEvents.filter(event => event.type === 'assistant/message')
    expect(onlyMessages, 'one committed image-only message').toHaveLength(1)
    const onlyCommitted = onlyMessages[0]!.data!.message
    expect(onlyCommitted.content.map((block: Record<string, any>) => block.type), 'no provisional text block')
      .toEqual(['image'])
    const onlyRef = onlyCommitted.content[0].attachment
    const onlyWindow = contentUpdatesFrom(recorder, sessionId, onlyFlight.fromUpdates, onlySettled.typedCut, 'image-only output')
    expect(onlyWindow, 'one notification for the image-only message').toHaveLength(1)
    expect(onlyWindow[0]!.update.sessionUpdate, 'standard image chunk').toBe('agent_message_chunk')
    expect(onlyWindow[0]!.update.messageId, 'durable message identity').toBe(onlyCommitted.id)
    assertImageContent(onlyWindow[0]!.update.content, onlyRef, 'image-only output')

    const failedText = 'po4c:tool-failed:v1'
    const failedFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: failedText }], failedText, 'failed tool output', recorder)
    const failedSettled = await finishCompletedPrompt(scene, sessionId, failedFlight, 'failed tool output', recorder)
    const failedWindow = contentUpdatesFrom(recorder, sessionId, failedFlight.fromUpdates, failedSettled.typedCut, 'failed tool output')
    const failedEvents = turnEventsOf(scene, sessionId, failedFlight.turn)
    const failedCall = failedEvents.find(event => event.type === 'tool/call')!.data!
    const failedResult = failedEvents.find(event => event.type === 'tool/result')!.data!.message
    expect(failedResult.isError, 'real failed tool result').toBe(true)
    expect(failedResult.toolCallId, 'exact failed call id').toBe(failedCall.callId)
    expect(failedWindow.length, 'one failed tool start, one failed result and the final answer').toBeGreaterThanOrEqual(3)
    expect(failedWindow[0]!.update.sessionUpdate, 'failed tool start').toBe('tool_call')
    expect(failedWindow[1]!.update.sessionUpdate, 'failed tool result').toBe('tool_call_update')
    expect(failedWindow.slice(2).every(update => update.update.sessionUpdate === 'agent_message_chunk'),
      'all remaining failed-tool updates are standard assistant chunks').toBe(true)
    expect(failedWindow[0]!.update.toolCallId, 'failed start call id').toBe(failedCall.callId)
    expect(failedWindow[1]!.update.toolCallId, 'failed result call id').toBe(failedCall.callId)
    expect(failedWindow[1]!.update.status, 'official failure becomes failed status').toBe('failed')
    assertTextChunks(failedWindow.slice(2),
      assistantText(failedEvents.filter(event => event.type === 'assistant/message').at(-1)), 'failed tool answer')

    // ── O3: generic files in live output and one canonical-history replay ───
    const assistantFileText = 'po4d:assistant-file:v1'
    const assistantFileFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: assistantFileText }],
      assistantFileText, 'assistant generic file', recorder)
    const assistantFileSettled = await finishCompletedPrompt(scene, sessionId, assistantFileFlight,
      'assistant generic file', recorder)
    const assistantFileEvents = turnEventsOf(scene, sessionId, assistantFileFlight.turn)
    const assistantFileMessage = assistantFileEvents.find(event => event.type === 'assistant/message')!.data!.message
    expect(assistantFileMessage.content.map((block: Record<string, any>) => block.type), 'committed assistant text/file/text')
      .toEqual(['text', 'file', 'text'])
    const assistantFileRef = assistantFileMessage.content[1].attachment
    const assistantFileStored = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'po4d-file-stored'
      && event.name === assistantFileRef.name && event.pid === hostPid, 'official Store assistant file proof')
    expect(assistantFileStored.attachmentId, 'assistant file durable ref').toBe(assistantFileRef.attachmentId)
    expect(assistantFileStored.sha256, 'assistant file source digest').toBe(assistantFileStored.sourceSha256)
    expect(assistantFileStored.readSha256, 'assistant file readback digest').toBe(assistantFileStored.sourceSha256)
    const assistantFileWindow = contentUpdatesFrom(recorder, sessionId, assistantFileFlight.fromUpdates, assistantFileSettled.typedCut, 'assistant generic file')
    expect(assistantFileWindow.at(-1)!.update.sessionUpdate, 'file residual is a standard agent chunk')
      .toBe('agent_message_chunk')
    expect(assistantFileWindow.at(-1)!.update.content?.type, 'file residual is appended last').toBe('resource')
    assertTextChunks(assistantFileWindow.slice(0, -1), contentText(assistantFileMessage.content), 'assistant file text')
    const assistantFileAttemptId = String(assistantFileWindow[0]!.update.messageId)
    expect(assistantFileWindow.at(-1)!.update.messageId, 'file residual shares the attempt id').toBe(assistantFileAttemptId)
    const assistantFileExpected = {
      uri: `dsh-attachment://sha256/${assistantFileStored.sha256}/${encodeURIComponent(assistantFileStored.name)}`,
      bytes: assistantFileStored.bytes,
      sha256: assistantFileStored.sha256,
      name: assistantFileStored.name,
    }
    assertResourceContent(assistantFileWindow.at(-1)!.update.content, assistantFileExpected, 'assistant generic file')

    const toolFileText = 'po4d:tool-file:v1'
    const toolFileFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: toolFileText }],
      toolFileText, 'tool generic file', recorder)
    const toolFileSettled = await finishCompletedPrompt(scene, sessionId, toolFileFlight,
      'tool generic file', recorder)
    const toolFileEvents = turnEventsOf(scene, sessionId, toolFileFlight.turn)
    const toolFileCall = toolFileEvents.find(event => event.type === 'tool/call')!.data!
    const toolFileResult = toolFileEvents.find(event => event.type === 'tool/result')!.data!.message
    expect(toolFileResult.isError, 'real successful file tool').toBe(false)
    expect(toolFileResult.toolCallId, 'file tool call attribution').toBe(toolFileCall.callId)
    expect(toolFileResult.content.map((block: Record<string, any>) => block.type), 'committed tool text/file/text')
      .toEqual(['text', 'file', 'text'])
    const toolFileRef = toolFileResult.content[1].attachment
    const toolFileStored = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'po4d-file-stored'
      && event.name === toolFileRef.name && event.pid === hostPid, 'official Store tool file proof')
    expect(toolFileStored.attachmentId, 'tool file durable ref equals the Store proof').toBe(toolFileRef.attachmentId)
    expect(toolFileStored.bytes, 'tool file durable bytes equal the Store proof').toBe(toolFileRef.bytes)
    expect(toolFileStored.sha256, 'tool file source digest is the Store source digest')
      .toBe(toolFileStored.sourceSha256)
    expect(toolFileStored.readSha256, 'tool file readback digest equals the source digest')
      .toBe(toolFileStored.sourceSha256)
    const toolFileWindow = contentUpdatesFrom(recorder, sessionId, toolFileFlight.fromUpdates, toolFileSettled.typedCut, 'tool generic file')
    expect(toolFileWindow.length, 'one file tool start, one result and the final answer').toBeGreaterThanOrEqual(3)
    expect(toolFileWindow[0]!.update.sessionUpdate, 'file tool start').toBe('tool_call')
    expect(toolFileWindow[0]!.update.toolCallId, 'file start call id').toBe(toolFileCall.callId)
    expect(toolFileWindow[1]!.update.sessionUpdate, 'file tool result').toBe('tool_call_update')
    expect(toolFileWindow.slice(2).every(update => update.update.sessionUpdate === 'agent_message_chunk'),
      'all remaining file-tool updates are standard assistant chunks').toBe(true)
    const toolFileUpdate = toolFileWindow[1]!.update
    expect(toolFileUpdate.toolCallId, 'file result call id').toBe(toolFileCall.callId)
    expect(toolFileUpdate.status, 'file result status').toBe('completed')
    expect(toolFileUpdate.content, 'complete ordered file result').toHaveLength(3)
    expect(toolFileUpdate.content[0], 'leading file tool text').toEqual({ type: 'content', content: toolFileResult.content[0] })
    expect(toolFileUpdate.content[2], 'trailing file tool text').toEqual({ type: 'content', content: toolFileResult.content[2] })
    const toolFileExpected = {
      uri: `dsh-attachment://sha256/${toolFileStored.sha256}/${encodeURIComponent(toolFileStored.name)}`,
      bytes: toolFileStored.bytes,
      sha256: toolFileStored.sha256,
      name: toolFileStored.name,
    }
    assertResourceContent(toolFileUpdate.content[1].content, toolFileExpected, 'tool generic file')
    assertTextChunks(toolFileWindow.slice(2),
      assistantText(toolFileEvents.filter(event => event.type === 'assistant/message').at(-1)), 'tool file answer')

    const closeBeforeLoad = await view.request(acp.methods.agent.session.close, { sessionId })
    expect(closeBeforeLoad, 'session/close is the standard empty object').toEqual({})
    const loadFromTyped = view.updates().length
    const loadFromDecoded = decoded.length
    const loaded = await view.request(acp.methods.agent.session.load, { sessionId, cwd: headerCwd, mcpServers: [] })
    expect(loaded, 'session/load returns a real attach object').not.toBeNull()
    expect(Array.isArray(loaded), 'session/load is never an array').toBe(false)
    const loadReply = replyCut(recorder, loadFromDecoded, loadFromTyped, 'load')
    expect(loadReply.response.errored, 'the actual load reply is successful').toBe(false)
    const loadWindow = typedUpdatesWindow(recorder, sessionId, loadFromTyped, loadReply.typedCut, 'load')
    const loadContent = loadWindow
      .filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
    const loadOccurrences = contentOccurrencesOf(loadContent)
    const loadResources = loadOccurrences.filter(occurrence => occurrence.content.type === 'resource')
    expect(loadResources, 'load replays exactly the three committed generic files').toHaveLength(3)
    expect(loadResources[0]!.update.sessionUpdate, 'TUI user file replay').toBe('user_message_chunk')
    expect(loadResources[0]!.update.messageId, 'TUI file durable message id').toBe(primed.messageId)
    assertResourceContent(loadResources[0]!.content, {
      uri: `dsh-attachment://sha256/${primed.sha256}/${encodeURIComponent(primed.name)}`,
      bytes: primed.bytes,
      sha256: primed.sha256,
      name: primed.name,
    }, 'loaded TUI generic file')
    expect(loadResources[1]!.update.sessionUpdate, 'assistant file replay').toBe('agent_message_chunk')
    expect(loadResources[1]!.update.messageId, 'assistant file durable message id').toBe(assistantFileMessage.id)
    assertResourceContent(loadResources[1]!.content, assistantFileExpected, 'loaded assistant generic file')
    expect(loadResources[2]!.update.sessionUpdate, 'tool file replay').toBe('tool_call_update')
    expect(loadResources[2]!.update.toolCallId, 'tool file durable call id').toBe(toolFileCall.callId)
    expect(loadResources[2]!.position, 'tool file keeps its canonical content position').toBe(1)
    assertResourceContent(loadResources[2]!.content, toolFileExpected, 'loaded tool generic file')

    const loadAssistantBlocks = loadOccurrences
      .filter(occurrence => occurrence.update.messageId === assistantFileMessage.id)
      .map(occurrence => occurrence.content)
    const loadAssistantTypes = loadAssistantBlocks.map(block => block.type)
    const loadAssistantFileIndex = loadAssistantTypes.indexOf('resource')
    expect(loadAssistantFileIndex, 'assistant generic file has leading text').toBeGreaterThan(0)
    expect(loadAssistantTypes.slice(loadAssistantFileIndex + 1), 'assistant generic file has trailing text')
      .toContain('text')
    expect(contentText(loadAssistantBlocks.slice(0, loadAssistantFileIndex).filter(block => block.type === 'text')),
      'assistant loaded leading text equals the committed leading block').toBe(contentText([assistantFileMessage.content[0]]))
    expect(contentText(loadAssistantBlocks.slice(loadAssistantFileIndex + 1).filter(block => block.type === 'text')),
      'assistant loaded trailing text equals the committed trailing block').toBe(contentText([assistantFileMessage.content[2]]))

    const loadImages = loadOccurrences.filter(occurrence => occurrence.content.type === 'image')
    expect(loadImages, 'load replays exactly the three committed images').toHaveLength(3)
    assertImageContent(loadImages[0]!.content, mixedRef, 'loaded mixed image')
    expect(loadImages[0]!.update.sessionUpdate, 'mixed image replay update kind').toBe('agent_message_chunk')
    expect(loadImages[0]!.update.messageId, 'mixed image durable message id').toBe(mixedCommitted.id)
    assertImageContent(loadImages[1]!.content, toolRef, 'loaded tool image')
    expect(loadImages[1]!.update.sessionUpdate, 'tool image replay update kind').toBe('tool_call_update')
    expect(loadImages[1]!.update.toolCallId, 'tool image durable call id').toBe(toolCall.callId)
    expect(loadImages[1]!.position, 'tool image keeps its canonical content position').toBe(1)
    assertImageContent(loadImages[2]!.content, onlyRef, 'loaded image-only image')
    expect(loadImages[2]!.update.messageId, 'image-only durable message id').toBe(onlyCommitted.id)

    const loadMixedBlocks = loadOccurrences
      .filter(occurrence => occurrence.update.messageId === mixedCommitted.id)
      .map(occurrence => occurrence.content)
    const loadMixedTypes = loadMixedBlocks.map(block => block.type)
    const loadMixedImageIndex = loadMixedTypes.indexOf('image')
    expect(loadMixedImageIndex, 'mixed assistant has leading text').toBeGreaterThan(0)
    expect(loadMixedTypes.slice(loadMixedImageIndex + 1), 'mixed assistant has trailing text').toContain('text')
    expect(contentText(loadMixedBlocks.slice(0, loadMixedImageIndex).filter(block => block.type === 'text')),
      'mixed loaded leading text equals the committed leading block').toBe(contentText([mixedCommitted.content[0]]))
    expect(contentText(loadMixedBlocks.slice(loadMixedImageIndex + 1).filter(block => block.type === 'text')),
      'mixed loaded trailing text equals the committed trailing block').toBe(contentText([mixedCommitted.content[2]]))

    const loadFrames = decoded.slice(loadFromDecoded, loadReply.responseIndex + 1)
      .map(record => frames[record.index])
    expect(loadFrames.length, 'load produced real inbound frames').toBeGreaterThan(0)
    for (const frame of loadFrames) {
      expect(frame, 'every actual load frame through its reply fits the derived allowance').toBeLessThanOrEqual(derivedBudget)
    }

    // ── O4: real missing Store objects fail the flight, not the Turn ───────
    const missingImageText = 'po4c:missing-image:v1'
    const missingImageFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: missingImageText }],
      missingImageText, 'missing image output', recorder)
    const missingImageSettled = await finishFailedPrompt(scene, sessionId, missingImageFlight,
      'missing image output', recorder)
    const missingImageError = missingImageSettled.error as Record<string, any>
    expect(missingImageError, 'official SDK RequestError').toBeInstanceOf(acp.RequestError)
    expect(missingImageError.data?.code, 'stable business code').toBe('LOCAL_ACP_PROMPT_ATTACHMENT_READ_FAILED')
    const missingImageWindow = contentUpdatesFrom(recorder, sessionId, missingImageFlight.fromUpdates,
      missingImageSettled.typedCut, 'missing image output')
    expect(missingImageWindow, 'no partial image content').toHaveLength(0)
    const missingImageEvents = turnEventsOf(scene, sessionId, missingImageFlight.turn)
    const missingImageRef = missingImageEvents.find(event => event.type === 'assistant/message')!
      .data!.message.content[0].attachment
    const missingImageProof = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'po4c-missing-image-rejected' && event.attachmentId === missingImageRef.attachmentId
        && event.pid === hostPid, 'official Store missing image rejection')
    expect(missingImageProof.code, 'real absent object').toBe('ATTACHMENT_NOT_FOUND')

    const missingFileText = 'po4d:missing-file:v1'
    const missingFileFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: missingFileText }],
      missingFileText, 'missing file output', recorder)
    const missingFileSettled = await finishFailedPrompt(scene, sessionId, missingFileFlight,
      'missing file output', recorder)
    const missingFileError = missingFileSettled.error as Record<string, any>
    expect(missingFileError, 'official SDK RequestError').toBeInstanceOf(acp.RequestError)
    expect(missingFileError.data?.code, 'stable business code').toBe('LOCAL_ACP_PROMPT_ATTACHMENT_READ_FAILED')
    const missingFileWindow = contentUpdatesFrom(recorder, sessionId, missingFileFlight.fromUpdates,
      missingFileSettled.typedCut, 'missing file output')
    expect(missingFileWindow, 'no partial resource content').toHaveLength(0)
    const missingFileEvents = turnEventsOf(scene, sessionId, missingFileFlight.turn)
    const missingFileRef = missingFileEvents.find(event => event.type === 'assistant/message')!
      .data!.message.content[0].attachment
    const missingFileProof = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'po4d-missing-file-rejected' && event.attachmentId === missingFileRef.attachmentId
        && event.pid === hostPid, 'official Store missing file rejection')
    expect(missingFileProof.code, 'real absent object').toBe('ATTACHMENT_NOT_FOUND')

    const healthText = 'po4c:health'
    const healthFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: healthText }],
      healthText, 'output health', recorder)
    const healthSettled = await finishCompletedPrompt(scene, sessionId, healthFlight, 'output health', recorder)
    const healthWindow = contentUpdatesFrom(recorder, sessionId, healthFlight.fromUpdates,
      healthSettled.typedCut, 'output health')
    assertTextChunks(healthWindow, assistantText(turnEventsOf(scene, sessionId, healthFlight.turn)
      .filter(event => event.type === 'assistant/message').at(-1)), 'output health')
    const observedBusinessUpdates = recorder.view.updates()
      .filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
    const attributedBusinessUpdates = mixedWindow.length + toolWindow.length + onlyWindow.length
      + failedWindow.length + assistantFileWindow.length + toolFileWindow.length
      + loadContent.length + healthWindow.length + missingImageWindow.length + missingFileWindow.length
    expect(observedBusinessUpdates.length,
      'every observed business update belongs to exactly one validated request/replay window')
      .toBe(attributedBusinessUpdates)
    assertDecodedTypedCorrespondence(recorder, sessionId, 'output connection')
    const finalStatus = await scene.hostStatus(host)
    expect(finalStatus.localHost?.hostPid, 'the Host process is unchanged').toBe(hostPid)
    expect(finalStatus.localHost?.instanceId, 'the Host instance is unchanged').toBe(hostIdentity.instanceId)
    await tui.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === sessionId
      && record.surfaceMounted === true && record.transport === 'connected', 'the TUI keeps its Session')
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
    const currentView = view
    const currentCarrier = carrier
    const currentTui = tui
    if (currentView !== undefined) await runCleanup('output View close', () => currentView.close())
    if (currentCarrier !== undefined) await runCleanup('output carrier close', () => currentCarrier.close())
    const currentPeer = peer
    if (currentPeer !== undefined) await runCleanup('output peer finalize', () => scene.finishEntry(currentPeer))
    if (currentTui !== undefined && !currentTui.closed) {
      await runCleanup('output TUI composer readiness', () => waitForComposerSeat(currentTui, 'output TUI cleanup'))
      await runCleanup('output TUI graceful exit', () => currentTui.exitGracefully())
      await runCleanup('output TUI close', async () => {
        const exit = await currentTui.close()
        if (exit.code !== 0 || exit.signal !== null) throw new Error(`native exit ${JSON.stringify(exit)}`)
      })
    }
    await runCleanup('output Scene dispose', () => scene.dispose())
    if (primary !== undefined) {
      if (cleanupErrors.length > 0) {
        throw new AggregateError([primary, ...cleanupErrors], 'ACP output failure and cleanup failures')
      }
    } else if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'ACP output cleanup failures')
    }
  }
})
