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

const READ_ONLY_PROJECTION_KINDS = new Set([
  'plan', 'plan_update', 'plan_removed', 'session_info_update', 'usage_update',
  'compaction_update', 'subagent_update', 'session_message', 'notice',
  'available_commands_update', 'config_option_update',
])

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

function splitFrame(frame: string): string {
  const lines = frame.split('\n')
  const ruleIndices: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (/^─{10,}$/u.test(lines[index]!.trim())) ruleIndices.push(index)
  }
  if (ruleIndices.length < 2) return ''
  return lines.slice(ruleIndices.at(-2)! + 1, ruleIndices.at(-1)!).join('\n')
}

async function waitForComposerContains(client: SplitProcessClient, needle: string, label: string): Promise<string> {
  return await waitForFrame(client, frame => splitFrame(frame).includes(needle), label, 60_000)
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
  const initialized = await view.initialize()
  expect(initialized.protocolVersion, `${label}: ACP v1`).toBe(1)
  return { carrier, view, initialized }
}

/** Wait for one fresh Host stdout record after the explicit cut. */
async function waitForHostRecordAfter(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  fromIndex: number,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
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

function messageUserText(message: Record<string, any>): string {
  return contentText(message?.content)
}

interface PendingFlight {
  readonly start: number
  readonly fromUpdates: number
  readonly fromFrames: number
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
  frames: number[],
): Promise<PendingFlight> {
  const start = scene.sessionEvents(sessionId)?.length ?? 0
  const fromUpdates = view.updates().length
  const fromFrames = frames.length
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
    fromFrames,
    requestId: String(admitted.source.rpcId),
    message: durable.data!,
    turn,
    pending,
  }
}

async function finishCompletedPrompt(
  scene: SplitProcessScene,
  sessionId: string,
  flight: PendingFlight,
  label: string,
): Promise<Record<string, any>> {
  const [end, settled] = await Promise.all([
    scene.waitForSessionEvent(sessionId, flight.start,
      event => event.type === 'turn/end' && event.data?.turn === flight.turn, `${label}: turn/end`),
    flight.pending,
  ])
  expect(end.data?.reason?.kind, `${label}: real completed turn`).toBe('completed')
  if (!settled.ok) throw settled.error
  expect(settled.value.stopReason, `${label}: SDK stop reason`).toBe('end_turn')
  return settled.value
}

function contentUpdatesFrom(view: SplitAcpViewClient, sessionId: string, from: number): readonly { ordinal: number; update: Record<string, any> }[] {
  return view.updates().slice(from)
    .filter(update => update.sessionId === sessionId && CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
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
    await tui.type(`/attach ${JSON.stringify(tuiPath)}`)
    await waitForComposerContains(tui, '/attach', 'output TUI typed attach command')
    await tui.press('Enter')
    await waitForFrame(tui, frame => /\[file #\d+ \([^)]+\)\]/u.test(splitFrame(frame)),
      'output TUI staged the Client-local file', 60_000)
    await tui.type(` ${tuiMarker}`)
    await waitForComposerContains(tui, tuiMarker, 'output TUI marker draft')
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
    const incoming: Record<string, any>[] = []
    const opened = await openView(scene, host, 'acp-output-view', {
      observeFrameBytes: bytes => frames.push(bytes),
      observeIncoming: message => incoming.push(message),
    })
    carrier = opened.carrier
    view = opened.view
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
    expect(view.updates(sessionId).filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate))),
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
    const mixedFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: mixedText }], mixedText, 'mixed output', frames)
    await finishCompletedPrompt(scene, sessionId, mixedFlight, 'mixed output')
    const mixedWindow = contentUpdatesFrom(view, sessionId, mixedFlight.fromUpdates)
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
    expect(mixedWindow.every(update => update.update.sessionUpdate === 'agent_message_chunk'),
      'only standard agent message chunks').toBe(true)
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
    const mixedWindowFrames = frames.slice(mixedFlight.fromFrames)
    const mixedLargeFrames = mixedWindowFrames.filter(bytes => bytes > LEGACY_FRAME_BYTES)
    expect(mixedLargeFrames.length, 'at least one near-ceiling image frame').toBeGreaterThanOrEqual(1)
    for (const frame of mixedLargeFrames) {
      expect(frame, 'mixed image frame above the legacy cap').toBeGreaterThan(LEGACY_FRAME_BYTES)
      expect(frame, 'mixed image frame within the derived allowance').toBeLessThanOrEqual(derivedBudget)
    }

    const toolText = 'po4c:tool-content:v1'
    const toolFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: toolText }], toolText, 'tool output', frames)
    await finishCompletedPrompt(scene, sessionId, toolFlight, 'tool output')
    const toolWindow = contentUpdatesFrom(view, sessionId, toolFlight.fromUpdates)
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
    const toolWindowFrames = frames.slice(toolFlight.fromFrames)
    const toolLargeFrames = toolWindowFrames.filter(bytes => bytes > LEGACY_FRAME_BYTES)
    expect(toolLargeFrames.length, 'at least one near-ceiling tool frame').toBeGreaterThanOrEqual(1)
    for (const frame of toolLargeFrames) {
      expect(frame, 'tool frame above the legacy cap').toBeGreaterThan(LEGACY_FRAME_BYTES)
      expect(frame, 'tool frame within the derived allowance').toBeLessThanOrEqual(derivedBudget)
    }

    // ── O2: image-only and a real failed tool are independent semantics ─────
    const onlyText = 'po4c:assistant-image-only:v1'
    const onlyFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: onlyText }], onlyText, 'image-only output', frames)
    await finishCompletedPrompt(scene, sessionId, onlyFlight, 'image-only output')
    const onlyEvents = turnEventsOf(scene, sessionId, onlyFlight.turn)
    const onlyMessages = onlyEvents.filter(event => event.type === 'assistant/message')
    expect(onlyMessages, 'one committed image-only message').toHaveLength(1)
    const onlyCommitted = onlyMessages[0]!.data!.message
    expect(onlyCommitted.content.map((block: Record<string, any>) => block.type), 'no provisional text block')
      .toEqual(['image'])
    const onlyRef = onlyCommitted.content[0].attachment
    const onlyWindow = contentUpdatesFrom(view, sessionId, onlyFlight.fromUpdates)
    expect(onlyWindow, 'one notification for the image-only message').toHaveLength(1)
    expect(onlyWindow[0]!.update.sessionUpdate, 'standard image chunk').toBe('agent_message_chunk')
    expect(onlyWindow[0]!.update.messageId, 'durable message identity').toBe(onlyCommitted.id)
    assertImageContent(onlyWindow[0]!.update.content, onlyRef, 'image-only output')

    const failedText = 'po4c:tool-failed:v1'
    const failedFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: failedText }], failedText, 'failed tool output', frames)
    await finishCompletedPrompt(scene, sessionId, failedFlight, 'failed tool output')
    const failedWindow = contentUpdatesFrom(view, sessionId, failedFlight.fromUpdates)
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
    assertTextChunks(failedWindow.slice(2), assistantText(failedEvents.filter(event => event.type === 'assistant/message').at(-1)),
      'failed tool answer')

    // ── O3: generic files in live output and one canonical-history replay ───
    const assistantFileText = 'po4d:assistant-file:v1'
    const assistantFileFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: assistantFileText }],
      assistantFileText, 'assistant generic file', frames)
    await finishCompletedPrompt(scene, sessionId, assistantFileFlight, 'assistant generic file')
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
    const assistantFileWindow = contentUpdatesFrom(view, sessionId, assistantFileFlight.fromUpdates)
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
      toolFileText, 'tool generic file', frames)
    await finishCompletedPrompt(scene, sessionId, toolFileFlight, 'tool generic file')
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
    const toolFileWindow = contentUpdatesFrom(view, sessionId, toolFileFlight.fromUpdates)
    expect(toolFileWindow.length, 'one file tool start, one result and the final answer').toBeGreaterThanOrEqual(3)
    expect(toolFileWindow[0]!.update.sessionUpdate, 'file tool start').toBe('tool_call')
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
    assertTextChunks(toolFileWindow.slice(2), assistantText(toolFileEvents.filter(event => event.type === 'assistant/message').at(-1)),
      'tool file answer')

    const closeBeforeLoad = await view.request(acp.methods.agent.session.close, { sessionId })
    expect(closeBeforeLoad, 'session/close is the standard empty object').toEqual({})
    const loadFromUpdates = view.updates().length
    const loadFromFrames = frames.length
    const loaded = await view.request(acp.methods.agent.session.load, { sessionId, cwd: headerCwd, mcpServers: [] })
    expect(loaded, 'session/load returns a real attach object').not.toBeNull()
    expect(Array.isArray(loaded), 'session/load is never an array').toBe(false)
    const loadWindow = view.updates(sessionId).slice(loadFromUpdates)
      .filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
    expect(loadWindow.every(update => update.sessionId === sessionId), 'load output belongs to the exact Session').toBe(true)
    const loadResources = loadWindow.filter(update => {
      const value = update.update
      if (value.sessionUpdate === 'user_message_chunk' || value.sessionUpdate === 'agent_message_chunk') {
        return value.content?.type === 'resource'
      }
      return value.sessionUpdate === 'tool_call_update'
        && Array.isArray(value.content)
        && value.content.some((entry: Record<string, any>) => entry?.content?.type === 'resource')
    })
    expect(loadResources, 'load replays exactly the three committed generic files').toHaveLength(3)
    expect(loadResources[0]!.update.sessionUpdate, 'TUI user file replay').toBe('user_message_chunk')
    expect(loadResources[0]!.update.messageId, 'TUI file durable message id').toBe(primed.messageId)
    assertResourceContent(loadResources[0]!.update.content, {
      uri: `dsh-attachment://sha256/${primed.sha256}/${encodeURIComponent(primed.name)}`,
      bytes: primed.bytes,
      sha256: primed.sha256,
      name: primed.name,
    }, 'loaded TUI generic file')
    expect(loadResources[1]!.update.sessionUpdate, 'assistant file replay').toBe('agent_message_chunk')
    expect(loadResources[1]!.update.messageId, 'assistant file durable message id').toBe(assistantFileMessage.id)
    assertResourceContent(loadResources[1]!.update.content, assistantFileExpected, 'loaded assistant generic file')
    expect(loadResources[2]!.update.sessionUpdate, 'tool file replay').toBe('tool_call_update')
    expect(loadResources[2]!.update.toolCallId, 'tool file durable call id').toBe(toolFileCall.callId)
    assertResourceContent(
      loadResources[2]!.update.content.find((entry: Record<string, any>) => entry?.content?.type === 'resource')!.content,
      toolFileExpected,
      'loaded tool generic file',
    )
    const loadImageDigests = loadWindow.flatMap(update => {
      const content = update.update.content
      if (update.update.sessionUpdate === 'tool_call_update' && Array.isArray(content)) {
        return content.filter((entry: Record<string, any>) => entry?.content?.type === 'image')
          .map((entry: Record<string, any>) => String(entry.content.data ?? ''))
      }
      return content?.type === 'image' ? [String(content.data ?? '')] : []
    }).map(data => hash(Buffer.from(data, 'base64')))
    expect(loadImageDigests, 'canonical image history matches the committed refs in durable order')
      .toEqual([mixedStored.sha256, toolStored.sha256, mixedStored.sha256])
    const loadFrames = frames.slice(loadFromFrames)
    expect(loadFrames.length, 'load produced real inbound frames').toBeGreaterThan(0)
    expect(loadFrames.every(bytes => bytes <= derivedBudget || bytes <= LEGACY_FRAME_BYTES),
      'every load frame fits its frozen allowance').toBe(true)

    // ── O4: real missing Store objects fail the flight, not the Turn ───────
    const missingImageText = 'po4c:missing-image:v1'
    const missingImageFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: missingImageText }],
      missingImageText, 'missing image output', frames)
    const missingImageEnd = await scene.waitForSessionEvent(sessionId, missingImageFlight.start,
      event => event.type === 'turn/end' && event.data?.turn === missingImageFlight.turn, 'missing image turn end')
    expect(missingImageEnd.data?.reason?.kind, 'the Host turn reaches its real terminal').toBe('completed')
    const missingImageOutcome = await missingImageFlight.pending
    expect(missingImageOutcome.ok, 'the ACP request fails closed').toBe(false)
    const missingImageError = (missingImageOutcome as { ok: false; error: any }).error
    expect(missingImageError, 'official SDK RequestError').toBeInstanceOf(acp.RequestError)
    expect(missingImageError.data?.code, 'stable business code').toBe('LOCAL_ACP_PROMPT_ATTACHMENT_READ_FAILED')
    expect(contentUpdatesFrom(view, sessionId, missingImageFlight.fromUpdates), 'no partial image content')
      .toHaveLength(0)
    const missingImageEvents = turnEventsOf(scene, sessionId, missingImageFlight.turn)
    const missingImageRef = missingImageEvents.find(event => event.type === 'assistant/message')!
      .data!.message.content[0].attachment
    const missingImageProof = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'po4c-missing-image-rejected' && event.attachmentId === missingImageRef.attachmentId
        && event.pid === hostPid, 'official Store missing image rejection')
    expect(missingImageProof.code, 'real absent object').toBe('ATTACHMENT_NOT_FOUND')

    const missingFileText = 'po4d:missing-file:v1'
    const missingFileFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: missingFileText }],
      missingFileText, 'missing file output', frames)
    const missingFileEnd = await scene.waitForSessionEvent(sessionId, missingFileFlight.start,
      event => event.type === 'turn/end' && event.data?.turn === missingFileFlight.turn, 'missing file turn end')
    expect(missingFileEnd.data?.reason?.kind, 'the Host turn reaches its real terminal').toBe('completed')
    const missingFileOutcome = await missingFileFlight.pending
    expect(missingFileOutcome.ok, 'the ACP request fails closed').toBe(false)
    const missingFileError = (missingFileOutcome as { ok: false; error: any }).error
    expect(missingFileError, 'official SDK RequestError').toBeInstanceOf(acp.RequestError)
    expect(missingFileError.data?.code, 'stable business code').toBe('LOCAL_ACP_PROMPT_ATTACHMENT_READ_FAILED')
    expect(contentUpdatesFrom(view, sessionId, missingFileFlight.fromUpdates), 'no partial resource content')
      .toHaveLength(0)
    const missingFileEvents = turnEventsOf(scene, sessionId, missingFileFlight.turn)
    const missingFileRef = missingFileEvents.find(event => event.type === 'assistant/message')!
      .data!.message.content[0].attachment
    const missingFileProof = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'po4d-missing-file-rejected' && event.attachmentId === missingFileRef.attachmentId
        && event.pid === hostPid, 'official Store missing file rejection')
    expect(missingFileProof.code, 'real absent object').toBe('ATTACHMENT_NOT_FOUND')

    const healthText = 'po4c:health'
    const healthFlight = await beginPrompt(scene, view, sessionId, [{ type: 'text', text: healthText }],
      healthText, 'output health', frames)
    await finishCompletedPrompt(scene, sessionId, healthFlight, 'output health')
    const healthWindow = contentUpdatesFrom(view, sessionId, healthFlight.fromUpdates)
    assertTextChunks(healthWindow, assistantText(turnEventsOf(scene, sessionId, healthFlight.turn)
      .filter(event => event.type === 'assistant/message').at(-1)), 'output health')
    expect(frames.length, 'every complete inbound frame has one decoded message')
      .toBe(incoming.length)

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
