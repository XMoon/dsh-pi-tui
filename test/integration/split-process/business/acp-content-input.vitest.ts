/**
 * Split-process business anchor: real ACP content input.
 *
 * One real packed Host, one real TUI Client and one official ACP v1 SDK View
 * share Host authority. The controlled provider and the official Attachment
 * Store own every durable effect; the test observes the exact ACP request
 * identity, the committed user content and the real receipt lifecycle for
 * images, Markdown, embedded files, invalid admissions and cancellations.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk'
import sharp from 'sharp'
import { expect, test } from 'vitest'

import { makeProjectRoot, waitForFrame } from '../../../support/split-process-skills-ui.ts'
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

const PO4B_MARKER = 'po4b:markdown-host-files:v1'
const PO4B_BLOCK_1 = '# PO-4B Report\r\n\r\n- [report](./.po4b/report.md)\r\n- [missing](./.po4b/missing.md)\r\n- [private](./.po4b/private.md)\r\n\r\n'
const PO4B_BLOCK_2 = '```json\n{"path":"./.po4b/report.md","quote":"`literal`"}\n```\n\n**bold**  _italic_  中文🙂\n'
const PO4B_REPORT = 'PO4B HOST FILE BYTES\nline two: π\n'
const PO4B_PRIVATE = 'PO4B PRIVATE FILE MUST NOT BE READ\n'
const PO4E_MARKER = 'po4e:file-input:v1'
const CONTENT_UPDATE_KINDS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'user_message_chunk'])

interface InputDecodedRecord {
  method?: string
  sessionId?: string
  sessionUpdate?: string
  leaksReportBody: boolean
  leaksPrivateBody: boolean
}

/** Check decoded string values, never a JSON-escaped representation. */
function containsDecodedString(value: unknown, needle: string): boolean {
  if (typeof value === 'string') return value.includes(needle)
  if (Array.isArray(value)) return value.some(item => containsDecodedString(item, needle))
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(item => containsDecodedString(item, needle))
  }
  return false
}

function inputDecodedRecord(message: Record<string, any>): InputDecodedRecord {
  return {
    ...(typeof message.method === 'string' ? { method: message.method } : {}),
    ...(typeof message.params?.sessionId === 'string' ? { sessionId: message.params.sessionId } : {}),
    ...(typeof message.params?.update?.sessionUpdate === 'string'
      ? { sessionUpdate: message.params.update.sessionUpdate } : {}),
    leaksReportBody: containsDecodedString(message, PO4B_REPORT),
    leaksPrivateBody: containsDecodedString(message, PO4B_PRIVATE),
  }
}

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

function messageText(message: Record<string, any> | undefined): string {
  return contentText(message?.content)
}

function userText(event: SessionEvent | undefined): string {
  return messageText(event?.data)
}

function assistantText(event: SessionEvent | undefined): string {
  return messageText(event?.data?.message)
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

function deterministicFileBytes(seed: number, length: number): Buffer {
  const bytes = Buffer.alloc(length)
  for (let index = 0; index < length; index += 1) bytes[index] = (index * 37 + seed) % 256
  return bytes
}

function releaseBarrier(path: string): void {
  rmSync(path, { force: true })
  writeFileSync(path, 'release\n', { mode: 0o600, flag: 'wx' })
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
  options: { observeIncoming?: (message: Record<string, any>) => void } = {},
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

interface StartedPrompt {
  readonly start: number
  readonly fromUpdates: number
  readonly requestId: string
  readonly admitted: Record<string, any>
  readonly durable: Record<string, any>
  readonly pending: Promise<{ ok: true; value: Record<string, any> } | { ok: false; error: unknown }>
}

interface RawPrompt {
  readonly start: number
  readonly fromUpdates: number
  readonly pending: Promise<{ ok: true; value: Record<string, any> } | { ok: false; error: unknown }>
}

/** Send one real SDK prompt and keep its settlement guarded; no insertion wait. */
function startRawPrompt(
  view: SplitAcpViewClient,
  scene: SplitProcessScene,
  sessionId: string,
  prompt: ReadonlyArray<Record<string, any>>,
): RawPrompt {
  return {
    start: scene.sessionEvents(sessionId)?.length ?? 0,
    fromUpdates: view.updates().length,
    pending: view.request(acp.methods.agent.session.prompt, { sessionId, prompt })
      .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error })),
  }
}

interface InsertionFact {
  readonly admitted: Record<string, any>
  readonly event: SessionEvent
}

async function waitForInsertion(
  scene: SplitProcessScene,
  sessionId: string,
  start: number,
  match: (message: Record<string, any>) => boolean,
  label: string,
): Promise<InsertionFact> {
  const inserted = await scene.waitForSessionEvent(sessionId, start, event => {
    if (event.type !== 'agent/inbox/spliced') return false
    const messages = event.data?.inserted
    return Array.isArray(messages) && messages.some((message: Record<string, any>) =>
      message?.source?.kind === 'user' && match(message))
  }, `${label}: authored Inbox insertion`)
  const admitted = (inserted.data!.inserted as Record<string, any>[])
    .find(message => message.source?.kind === 'user' && match(message))!
  expect(typeof admitted.source?.rpcId, `${label}: official source.rpcId`).toBe('string')
  expect(String(admitted.source.rpcId).length, `${label}: non-empty source.rpcId`).toBeGreaterThan(0)
  return { admitted, event: inserted }
}

async function startCommittedPrompt(
  scene: SplitProcessScene,
  view: SplitAcpViewClient,
  sessionId: string,
  prompt: ReadonlyArray<Record<string, any>>,
  match: (message: Record<string, any>) => boolean,
  label: string,
): Promise<StartedPrompt> {
  const raw = startRawPrompt(view, scene, sessionId, prompt)
  const insertion = await waitForInsertion(scene, sessionId, raw.start, match, label)
  const admitted = insertion.admitted
  const durable = await scene.waitForSessionEvent(sessionId, raw.start,
    event => event.type === 'user/message' && event.data?.source?.rpcId === admitted.source.rpcId,
    `${label}: durable user/message`)
  expect(durable.data?.id, `${label}: the committed message is the exact inserted occurrence`).toBe(admitted.id)
  expect(durable.data?.source?.kind, `${label}: the committed source is the authored user`).toBe('user')
  expect(durable.data?.source?.rpcId, `${label}: the committed rpc id is the inserted rpc id`).toBe(admitted.source.rpcId)
  return { start: raw.start, fromUpdates: raw.fromUpdates, requestId: String(admitted.source.rpcId), admitted, durable: durable.data!, pending: raw.pending }
}

function claimedTurn(scene: SplitProcessScene, sessionId: string, start: number, messageId: string, label: string): number {
  const events = scene.sessionEvents(sessionId) ?? []
  const userIndex = events.findIndex((event, index) => index >= start
    && event.type === 'user/message' && event.data?.id === messageId)
  expect(userIndex, `${label}: durable message belongs to the cut`).toBeGreaterThanOrEqual(start)
  const turnStart = events.slice(start, userIndex).findLast(event => event.type === 'turn/start')
  expect(turnStart, `${label}: a real turn/start precedes the claim`).toBeDefined()
  const turn = Number(turnStart!.data?.turn)
  expect(Number.isInteger(turn), `${label}: integer turn identity`).toBe(true)
  expect(events.slice(start, userIndex).some(event => event.type === 'turn/end' && event.data?.turn === turn),
    `${label}: the claiming turn already ended`).toBe(false)
  return turn
}

async function finishCompletedPrompt(
  scene: SplitProcessScene,
  sessionId: string,
  started: StartedPrompt,
  turn: number,
  label: string,
): Promise<Record<string, any>> {
  const [end, settled] = await Promise.all([
    scene.waitForSessionEvent(sessionId, started.start,
      event => event.type === 'turn/end' && event.data?.turn === turn, `${label}: turn/end`),
    started.pending,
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

function turnEventsOf(scene: SplitProcessScene, sessionId: string, turn: number): SessionEvent[] {
  return (scene.sessionEvents(sessionId) ?? []).filter(event => event.data?.turn === turn)
}

interface ResourceOccurrence {
  readonly update: Record<string, any>
  readonly content: Record<string, any>
}

/** Flatten resource blocks including entries inside a tool result update. */
function resourceOccurrencesOf(updates: readonly { update: Record<string, any> }[]): ResourceOccurrence[] {
  const occurrences: ResourceOccurrence[] = []
  for (const entry of updates) {
    const update = entry.update
    if (update.content?.type === 'resource') occurrences.push({ update, content: update.content })
    if (Array.isArray(update.content)) {
      for (const block of update.content) {
        if (block?.content?.type === 'resource') occurrences.push({ update, content: block.content })
      }
    }
  }
  return occurrences
}

interface ImageProbe {
  sessionId: string
  messageId?: string
  rpcId?: string
  attachmentId: string
  mediaType: string
  bytes: number
  sha256: string
  success: boolean
}

async function waitForImageProbe(
  probePath: string,
  predicate: (probe: ImageProbe) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<ImageProbe> {
  const started = Date.now()
  for (;;) {
    if (existsSync(probePath)) {
      const probes = readFileSync(probePath, 'utf8').split('\n').filter(Boolean).flatMap(line => {
        try { return [JSON.parse(line) as ImageProbe] } catch { return [] }
      })
      const match = probes.find(probe => probe.success === true && predicate(probe))
      if (match !== undefined) return match
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching Host readImage probe within ${String(timeoutMs)}ms`)
    }
    await sleep(25)
  }
}

function assertDurableImage(content: Record<string, any>, bytes: Buffer, label: string): void {
  expect(content?.type, `${label}: one standard image block`).toBe('image')
  expect(content.attachment?.attachmentId, `${label}: durable digest`)
    .toBe(`sha256:${hash(bytes)}`)
  expect(content.attachment?.bytes, `${label}: durable byte length`).toBe(bytes.byteLength)
  expect(content.attachment?.mediaType, `${label}: durable media type`).toBe('image/png')
}

async function waitForUploadEvent(
  workRoot: string,
  kind: string,
  predicate: (event: WorkEvent) => boolean,
  label: string,
): Promise<WorkEvent> {
  return await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === kind && predicate(event), label)
}

test('real ACP content input commits images, Markdown, embedded files and exact cancellations through the Host authority', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let tui: SplitProcessClient | undefined
  let peer: QualificationClientHandle | undefined
  let carrier: AcpCarrier | undefined
  let view: SplitAcpViewClient | undefined
  let barrierPaths: {
    tuiHold: string
    admissionArm: string
    admissionRelease: string
    uploadHold: string
  } | undefined
  try {
    const workspace = makeProjectRoot(join(scene.workDir, 'acp-input-workspace'))
    const clientLocal = join(scene.workDir, 'acp-input-client-local')
    mkdirSync(clientLocal, { recursive: true, mode: 0o700 })
    const smallPng = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#20a040' } }).png().toBuffer()
    const latePng = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#4020d0' } }).png().toBuffer()
    const largePixels = Buffer.alloc(640 * 640 * 3)
    let state = 0x5eed1234
    for (let index = 0; index < largePixels.length; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      largePixels[index] = state >>> 23
    }
    const largePng = await sharp(largePixels, { raw: { width: 640, height: 640, channels: 3 } })
      .png({ compressionLevel: 1 }).toBuffer()
    expect(largePng.byteLength, 'large input PNG exceeds 1 MiB').toBeGreaterThan(1024 * 1024)
    expect(largePng.byteLength, 'large input PNG stays under 2 MiB').toBeLessThan(2 * 1024 * 1024)
    const overPixels = Buffer.alloc(1100 * 1100 * 3)
    state = 0x7700aa11
    for (let index = 0; index < overPixels.length; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      overPixels[index] = state >>> 24
    }
    const overPng = await sharp(overPixels, { raw: { width: 1100, height: 1100, channels: 3 } })
      .png({ compressionLevel: 1 }).toBuffer()
    expect(overPng.byteLength, 'over-limit control exceeds the Store ceiling').toBeGreaterThan(2 * 1024 * 1024)

    const host = await scene.startHost({ scenario: 'acp-content-input' })
    const hostIdentity = { ...host.ready.localHost }
    const hostPid = Number(hostIdentity.hostPid)
    expect(host.workloadRoot, 'the Host publishes its workload root').toBeTypeOf('string')
    const workRoot = host.workloadRoot!
    barrierPaths = {
      tuiHold: join(workRoot, 'tui.release'),
      admissionArm: join(workRoot, 'image-admission.arm'),
      admissionRelease: join(workRoot, 'image-admission.release'),
      uploadHold: join(workRoot, 'file-upload.release'),
    }
    const { tuiHold, admissionArm, admissionRelease, uploadHold } = barrierPaths
    for (const path of [tuiHold, admissionArm, admissionRelease, uploadHold]) rmSync(path, { force: true })
    peer = await enableAcp(scene)

    const dirs = clientDirectories(scene, 'acp-input-tui')
    tui = await scene.startClient({ label: 'acp-input-tui', home: dirs.home, cwd: workspace })
    await waitForFrame(tui, frame => frame.includes('❯'), 'input TUI composer')
    const beforeSession = new Set(await scene.sessionIds())
    await tui.submit('c1-scene-seed')
    const sessionId = await scene.waitForNewSessionId(beforeSession, 'input TUI Session creation')
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'user/message'
      && userText(event) === 'c1-scene-seed', 'input TUI seed user/message')
    const seedEvents = scene.sessionEvents(sessionId) ?? []
    const seedUserIndex = seedEvents.findIndex(event => event.type === 'user/message' && userText(event) === 'c1-scene-seed')
    const seedTurn = Number(seedEvents.slice(0, seedUserIndex).findLast(event => event.type === 'turn/start')?.data?.turn)
    await scene.waitForSessionEvent(sessionId, seedUserIndex, event => event.type === 'turn/end'
      && event.data?.turn === seedTurn && event.data?.reason?.kind === 'completed', 'input TUI seed turn end')
    const header = await scene.waitForHostSessionHeader(sessionId, 'input Session header')
    expect(String((header as Record<string, any>).cwd), 'the Host Session cwd is the real workspace').toBe(workspace)
    await tui.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === sessionId
      && record.surfaceMounted === true && record.transport === 'connected', 'input TUI mounted the Session')

    const decoded: InputDecodedRecord[] = []
    const opened = await openView(scene, host, 'acp-input-view', {
      observeIncoming: message => decoded.push(inputDecodedRecord(message)),
    })
    carrier = opened.carrier
    view = opened.view
    const capabilities = opened.initialized.agentCapabilities
    expect(capabilities?.promptCapabilities?.image, 'the image-capable route is advertised').toBe(true)
    expect(capabilities?.promptCapabilities?.audio, 'audio stays disabled').toBe(false)
    expect(capabilities?.promptCapabilities?.embeddedContext, 'the real embedded file seam is advertised').toBe(true)
    const resumed = await view.request(acp.methods.agent.session.resume, { sessionId, cwd: workspace, mcpServers: [] })
    expect(resumed, 'resume returns a real attach object').not.toBeNull()
    expect(Array.isArray(resumed), 'resume is never an array').toBe(false)
    expect(view.updates(sessionId).filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate))),
      'resume replays no history').toHaveLength(0)

    const probePath = host.imageProbePath
    expect(probePath, 'the input scenario exposes its readImage probe path').toBeTypeOf('string')
    const effectiveLimits = await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4a-image-limits'
      && event.pid === hostPid, 'effective official input attachment limits')
    expect(effectiveLimits.maxImageBytes, 'the real Store per-image ceiling').toBe(2 * 1024 * 1024)

    // ── I1: image-only large frame, then mixed literal order ────────────────
    const outBefore = (await carrier.facts()).bytesOut
    const imageOnly = await startCommittedPrompt(scene, view, sessionId,
      [{ type: 'image', mimeType: 'image/png', data: largePng.toString('base64') }],
      message => Array.isArray(message.content) && message.content.length === 1
        && message.content[0]?.type === 'image', 'image-only input')
    const imageOnlyTurn = claimedTurn(scene, sessionId, imageOnly.start, String(imageOnly.durable.id), 'image-only input')
    await finishCompletedPrompt(scene, sessionId, imageOnly, imageOnlyTurn, 'image-only input')
    const outAfter = (await carrier.facts()).bytesOut
    expect(outAfter - outBefore, 'the real SDK request frame crossed the legacy 1 MiB ceiling')
      .toBeGreaterThan(1024 * 1024)
    const imageOnlyContent = imageOnly.durable.content as Record<string, any>[]
    expect(imageOnlyContent.map(block => block.type), 'image-only admission writes no empty text block').toEqual(['image'])
    assertDurableImage(imageOnlyContent[0]!, largePng, 'image-only input')
    const imageOnlyProbe = await waitForImageProbe(probePath!,
      probe => probe.sessionId === sessionId && probe.rpcId === imageOnly.requestId,
      'image-only Host readImage probe')
    expect(imageOnlyProbe.messageId, 'the probe names the exact durable message').toBe(imageOnly.durable.id)
    expect(imageOnlyProbe.attachmentId, 'probe ref').toBe(`sha256:${hash(largePng)}`)
    expect(imageOnlyProbe.bytes, 'probe bytes').toBe(largePng.byteLength)
    expect(imageOnlyProbe.mediaType, 'probe media type').toBe('image/png')
    expect(JSON.stringify(scene.sessionEvents(sessionId) ?? []).includes(largePng.toString('base64')),
      'durable history contains no inline Base64').toBe(false)

    const linkName = 'external "note"'
    const linkUri = 'file:///host/not-read.png'
    const mixedText = 'before<'
    const mixedAfter = '>after'
    const mixed = await startCommittedPrompt(scene, view, sessionId, [
      { type: 'text', text: mixedText },
      { type: 'image', mimeType: 'image/png', data: smallPng.toString('base64') },
      { type: 'resource_link', name: linkName, uri: linkUri },
      { type: 'text', text: mixedAfter },
    ], message => messageText(message).includes(mixedText) && message.content?.some((block: Record<string, any>) => block?.type === 'image'),
    'mixed input')
    const mixedTurn = claimedTurn(scene, sessionId, mixed.start, String(mixed.durable.id), 'mixed input')
    await finishCompletedPrompt(scene, sessionId, mixed, mixedTurn, 'mixed input')
    const mixedContent = mixed.durable.content as Record<string, any>[]
    expect(mixedContent.map(block => block.type), 'mixed committed block order').toEqual(['text', 'image', 'text'])
    expect(mixedContent[0]!.text, 'leading literal text').toBe(mixedText)
    assertDurableImage(mixedContent[1]!, smallPng, 'mixed input')
    expect(mixedContent[2]!.text, 'resource link literal is the exact JSON-escaped text')
      .toBe(`\n[resource_link name=${JSON.stringify(linkName)} uri=${JSON.stringify(linkUri)}]\n${mixedAfter}`)
    const mixedProbe = await waitForImageProbe(probePath!,
      probe => probe.sessionId === sessionId && probe.rpcId === mixed.requestId,
      'mixed Host readImage probe')
    expect(mixedProbe.attachmentId, 'mixed probe ref').toBe(`sha256:${hash(smallPng)}`)
    expect(mixedProbe.bytes, 'mixed probe bytes').toBe(smallPng.byteLength)

    // ── I2: real Markdown bytes and Host workspace locality ─────────────────
    const incomingFrom = decoded.length
    const markdown = await startCommittedPrompt(scene, view, sessionId, [{ type: 'text', text: PO4B_MARKER }],
      message => messageText(message) === PO4B_MARKER, 'Markdown input')
    const markdownTurn = claimedTurn(scene, sessionId, markdown.start, String(markdown.durable.id), 'Markdown input')
    await finishCompletedPrompt(scene, sessionId, markdown, markdownTurn, 'Markdown input')
    const markdownEvents = turnEventsOf(scene, sessionId, markdownTurn)
    const markdownMessages = markdownEvents.filter(event => event.type === 'assistant/message'
      && Array.isArray(event.data?.message?.content)
      && event.data.message.content.some((block: Record<string, any>) => block?.type !== 'tool-call'))
    expect(markdownMessages, 'one committed Markdown assistant message').toHaveLength(1)
    const markdownCommitted = markdownMessages[0]!.data!.message
    expect(markdownCommitted.content.map((block: Record<string, any>) => block.type), 'two standard text blocks')
      .toEqual(['text', 'text'])
    expect(markdownCommitted.content[0].text, 'first Markdown block').toBe(PO4B_BLOCK_1)
    expect(markdownCommitted.content[1].text, 'second Markdown block').toBe(PO4B_BLOCK_2)
    const markdownChunks = contentUpdatesFrom(view, sessionId, markdown.fromUpdates)
      .filter(update => update.update.sessionUpdate === 'agent_message_chunk' && update.update.content?.type === 'text')
    expect(markdownChunks.length, 'the stream may segment the blocks into legal chunks').toBeGreaterThan(0)
    const markdownIds = new Set(markdownChunks.map(update => update.update.messageId))
    expect(markdownIds.size, 'one stable attempt message id').toBe(1)
    expect(String(markdownChunks[0]!.update.messageId).length, 'non-empty attempt message id').toBeGreaterThan(0)
    expect(markdownChunks.map(update => String(update.update.content.text)).join(''), 'canonical Markdown bytes')
      .toBe(`${PO4B_BLOCK_1}${PO4B_BLOCK_2}`)
    const markdownDecoded = decoded.slice(incomingFrom)
    expect(markdownDecoded.filter(record => typeof record.method === 'string')
      .every(record => record.method === acp.methods.client.session.update),
    'no private/artifact/file RPC crossed the Markdown window').toBe(true)
    expect(markdownDecoded.some(record => record.leaksReportBody || record.leaksPrivateBody),
      'no decoded Markdown notification carries the Host report or private file body').toBe(false)
    const fileProof = await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4b-host-file-proof'
      && event.sessionId === sessionId && event.pid === hostPid, 'real Host workspace file proof')
    expect(fileProof.workspaceMatched, 'the official workingDirectory is the expected Host workspace').toBe(true)
    expect(fileProof.reportSha256, 'Host report bytes digest').toBe(hash(Buffer.from(PO4B_REPORT, 'utf8')))
    expect(fileProof.missing, 'missing sibling fails with ENOENT').toBe('ENOENT')
    expect(fileProof.unreadable, 'mode-000 sibling fails with EACCES').toBe('EACCES')
    const hostReport = readFileSync(join(workspace, '.po4b', 'report.md'))
    expect(hostReport.toString('utf8'), 'same-UID actual Host file bytes').toBe(PO4B_REPORT)
    let localMissing = false
    try {
      readFileSync(join(clientLocal, '.po4b', 'report.md'))
    } catch (error) {
      localMissing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
    expect(localMissing, 'the Client-local root is independent of the Host workspace').toBe(true)

    // ── I3: one actual embedded file use and its exact returned receipt ─────
    const fileBytes = deterministicFileBytes(941, 4096 + 7)
    const fileUri = 'file:///fixture/报告 1 (file).bin?x=1#frag'
    const fileNote = 'literal {{file}} 中文\r\nsecond'
    const fileHeader = `\n[resource uri=${JSON.stringify(fileUri)} mimeType="application/octet-stream"]\n`
    const fileExpectedText = `${PO4E_MARKER}\nbefore${fileHeader}`
      + `\n[resource uri="urn:po4e:note"]\n${fileNote}\nafter`
    const filePrompt = await startCommittedPrompt(scene, view, sessionId, [
      { type: 'text', text: `${PO4E_MARKER}\nbefore` },
      { type: 'resource', resource: { uri: fileUri, mimeType: 'application/octet-stream', blob: fileBytes.toString('base64') } },
      { type: 'resource', resource: { uri: 'urn:po4e:note', text: fileNote } },
      { type: 'text', text: 'after' },
    ], message => messageText(message).includes(PO4E_MARKER) && message.content?.some((block: Record<string, any>) => block?.type === 'file'),
    'embedded file input')
    const fileTurn = claimedTurn(scene, sessionId, filePrompt.start, String(filePrompt.durable.id), 'embedded file input')
    await finishCompletedPrompt(scene, sessionId, filePrompt, fileTurn, 'embedded file input')
    expect((filePrompt.durable.content as Record<string, any>[]).map(block => block.type), 'ordered durable text/file/text')
      .toEqual(['text', 'file', 'text'])
    const fileBlock = (filePrompt.durable.content as Record<string, any>[]).find(block => block.type === 'file')!
    expect(fileBlock.attachment?.name, 'stored leaf name').toBe('报告 1 (file).bin')
    expect(fileBlock.attachment?.attachmentId, 'stored file digest').toBe(`sha256:${hash(fileBytes)}`)
    expect(fileBlock.attachment?.bytes, 'stored file bytes').toBe(fileBytes.byteLength)
    const fileProbe = await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4e-file-probe'
      && event.sessionId === sessionId, 'official Store file read probe')
    expect(fileProbe.messageId, 'the probe names the exact durable file message').toBe(filePrompt.durable.id)
    expect(fileProbe.text, 'descriptive header and literal text are the exact user content').toBe(fileExpectedText)
    expect(fileProbe.contentTypes, 'durable content order').toEqual(['text', 'file', 'text'])
    expect(fileProbe.attachmentId, 'probe ref').toBe(`sha256:${hash(fileBytes)}`)
    expect(fileProbe.bytes, 'probe bytes').toBe(fileBytes.byteLength)
    expect(fileProbe.rpcId, 'probe request id').toBe(filePrompt.requestId)
    expect(fileProbe.resolveAfterConsumption, 'normal consumption retires the exact returned receipt')
      .toEqual([false])
    const fileUpload = await waitForUploadEvent(workRoot, 'po4e-upload-returned',
      event => event.sessionId === sessionId && event.name === '报告 1 (file).bin', 'normal file upload receipt')
    const fileBind = await waitForUploadEvent(workRoot, 'po4e-bind',
      event => event.sessionId === sessionId && event.requestId === filePrompt.requestId, 'normal file prompt receipt binding')
    expect(fileBind.receiptIds, 'the prompt bound the exact returned receipt').toEqual([fileUpload.receiptId])
    const fileModel = await waitForUploadEvent(workRoot, 'po4e-model',
      event => event.sessionId === sessionId && event.afterTool === false, 'model-visible file handle')
    expect(fileModel.handleCount, 'exactly one official file handle').toBe(1)
    expect(existsSync(String(fileModel.handlePaths[0])), 'the official generated handle exists on the Host').toBe(true)
    const fileTool = await waitForUploadEvent(workRoot, 'po4e-tool',
      event => event.sessionId === sessionId, 'real bash tool file read')
    expect(String(fileTool.toolText), 'the tool output carries the exact digest and path')
      .toContain(hash(fileBytes))
    expect(String(fileTool.toolText), 'the tool output carries the official handle path')
      .toContain(String(fileModel.handlePaths[0]))
    const fileToolEvents = turnEventsOf(scene, sessionId, fileTurn)
    const fileCall = fileToolEvents.find(event => event.type === 'tool/call')!.data!
    const fileResult = fileToolEvents.find(event => event.type === 'tool/result')!.data!.message
    expect(fileResult.isError, 'real successful digest tool').toBe(false)
    expect(fileResult.toolCallId, 'exact bash call attribution').toBe(fileCall.callId)
    const fileUpdates = contentUpdatesFrom(view, sessionId, filePrompt.fromUpdates)
    expect(fileUpdates.filter(update => update.update.sessionUpdate === 'tool_call'), 'one tool start').toHaveLength(1)
    expect(fileUpdates.find(update => update.update.sessionUpdate === 'tool_call')!.update.toolCallId,
      'start call id').toBe(fileCall.callId)
    expect(fileUpdates.find(update => update.update.sessionUpdate === 'tool_call_update')!.update.status,
      'completed tool status').toBe('completed')
    expect(fileUpdates.find(update => update.update.sessionUpdate === 'tool_call_update')!.update.toolCallId,
      'result call id').toBe(fileCall.callId)

    // ── I4: real admission negatives, one cleanup-only receipt and a fence ─
    const negativeStart = scene.sessionEvents(sessionId)?.length ?? 0
    const invalidBase64 = await view.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'image', mimeType: 'image/png', data: 'AA=A' }],
    }).then(() => undefined, error => error)
    expect(invalidBase64, 'non-canonical Base64 is rejected').toBeInstanceOf(acp.RequestError)
    expect((invalidBase64 as any).data?.code, 'malformed image reaches Host admission')
      .toBe('LOCAL_ACP_PROMPT_HOST_REJECTED')
    expect((invalidBase64 as any).data?.hostCode, 'malformed image keeps the Host code')
      .toBe('session/attachment-invalid')
    const mimeMismatch = await view.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'image', mimeType: 'image/jpeg', data: smallPng.toString('base64') }],
    }).then(() => undefined, error => error)
    expect(mimeMismatch, 'MIME/bytes mismatch is rejected').toBeInstanceOf(acp.RequestError)
    expect((mimeMismatch as any).data?.code, 'MIME mismatch reaches Host admission')
      .toBe('LOCAL_ACP_PROMPT_HOST_REJECTED')
    expect((mimeMismatch as any).data?.hostCode, 'MIME mismatch keeps the Host code')
      .toBe('session/attachment-invalid')
    const overLimit = await view.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'image', mimeType: 'image/png', data: overPng.toString('base64') }],
    }).then(() => undefined, error => error)
    expect(overLimit, 'the real per-image ceiling rejects the oversized raster').toBeInstanceOf(acp.RequestError)
    expect((overLimit as any).data?.code, 'oversize Host classification').toBe('LOCAL_ACP_PROMPT_HOST_REJECTED')
    expect((overLimit as any).data?.hostCode, 'oversize Host code').toBe('session/attachment-invalid')
    const firstBlob = deterministicFileBytes(942, 2048 + 3)
    const a4Error = await view.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [
        { type: 'text', text: 'po4e:a4-negative' },
        { type: 'resource', resource: { uri: 'file:///a4-first.bin', blob: firstBlob.toString('base64') } },
        { type: 'resource', resource: { uri: 'file:///a4-second.bin', blob: 'not-base64' } },
      ],
    }).then(() => undefined, error => error)
    expect(a4Error, 'the second real upload is rejected').toBeInstanceOf(acp.RequestError)
    expect((a4Error as any).data?.code, 'A4 reaches real Host admission').toBe('LOCAL_ACP_PROMPT_HOST_REJECTED')
    expect((a4Error as any).data?.hostCode, 'A4 keeps the Session Controller code').toBe('session/attachment-invalid')
    const a4Upload = await waitForUploadEvent(workRoot, 'po4e-upload-returned',
      event => event.sessionId === sessionId && event.name === 'a4-first.bin', 'A4 first upload receipt')
    const a4Retire = await waitForUploadEvent(workRoot, 'po4e-retire',
      event => event.sessionId === sessionId && event.receiptIds?.includes(a4Upload.receiptId),
      'A4 cleanup-only receipt retirement')
    expect(a4Retire.liveAfter, 'the exact returned receipt is dead after cleanup').toEqual([false])

    const healthText = `input-health-${String(process.pid)}`
    const health = await startCommittedPrompt(scene, view, sessionId, [{ type: 'text', text: healthText }],
      message => messageText(message) === healthText, 'input health fence')
    const healthTurn = claimedTurn(scene, sessionId, health.start, String(health.durable.id), 'input health fence')
    await finishCompletedPrompt(scene, sessionId, health, healthTurn, 'input health fence')
    const negativeEvents = scene.sessionEvents(sessionId)!.slice(negativeStart)
    const negativeAuthored = negativeEvents
      .filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
    expect(negativeAuthored.map(event => userText(event)), 'only the health fence is authored in the negative interval')
      .toEqual([healthText])
    const negativeInserted = negativeEvents.flatMap(event => event.type === 'agent/inbox/spliced'
      && Array.isArray(event.data?.inserted) ? event.data.inserted as Record<string, any>[] : [])
      .filter(message => message?.source?.kind === 'user')
    expect(negativeInserted.map(message => contentText(message.content)),
      'no negative request left a hidden inserted user occurrence').toEqual([healthText])
    expect(negativeInserted[0]?.id, 'the only insertion is the exact health fence').toBe(health.durable.id)

    // ── I5: two different resource windows inside one real held TUI Turn ────
    rmSync(tuiHold, { force: true })
    rmSync(admissionArm, { force: true })
    rmSync(admissionRelease, { force: true })
    const tuiHoldStart = scene.sessionEvents(sessionId)?.length ?? 0
    await tui.submit('po4a-held-tui')
    await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4a-tui-turn-held'
      && event.sessionId === sessionId, 'held TUI Turn')
    const tuiHeldUser = await scene.waitForSessionEvent(sessionId, tuiHoldStart,
      event => event.type === 'user/message' && userText(event) === 'po4a-held-tui', 'held TUI authored message')
    const tuiHeldTurn = claimedTurn(scene, sessionId, tuiHoldStart, String(tuiHeldUser.data!.id), 'held TUI Turn')

    const queuedBytes = deterministicFileBytes(944, 768 + 7)
    const queuedMatch = (message: Record<string, any>): boolean => messageText(message).includes('po4e:a6-queued')
      && message.content?.some((block: Record<string, any>) => block?.type === 'file')
    const queuedRaw = startRawPrompt(view, scene, sessionId, [
      { type: 'text', text: 'po4e:a6-queued' },
      { type: 'resource', resource: { uri: 'file:///queued/queued.bin', blob: queuedBytes.toString('base64') } },
    ])
    const queuedInsertion = await waitForInsertion(scene, sessionId, queuedRaw.start, queuedMatch, 'queued file prompt')
    const queuedAdmitted = queuedInsertion.admitted
    const queuedRequestId = String(queuedAdmitted.source.rpcId)
    const queuedUpload = await waitForUploadEvent(workRoot, 'po4e-upload-returned',
      event => event.sessionId === sessionId && event.name === 'queued.bin', 'queued file upload receipt')
    const queuedBind = await waitForUploadEvent(workRoot, 'po4e-bind',
      event => event.sessionId === sessionId && event.requestId === queuedRequestId, 'queued file receipt binding')
    expect(queuedBind.receiptIds, 'queued prompt bound its exact single receipt').toEqual([queuedUpload.receiptId])
    await view.notify(acp.methods.agent.session.cancel, { sessionId })
    const queuedRetire = await waitForUploadEvent(workRoot, 'po4e-retire',
      event => event.sessionId === sessionId && event.requestId === queuedRequestId
        && event.receiptIds?.includes(queuedUpload.receiptId), 'queued removal retirement')
    expect(queuedRetire.liveAfter, 'queued removal retires the receipt').toEqual([false])
    expect(queuedRetire.receiptIds, 'queued removal retires the exact single receipt').toEqual([queuedUpload.receiptId])
    const queuedCanceled = await scene.waitForSessionEvent(sessionId, queuedRaw.start, event => event.type === 'agent/inbox/spliced'
      && event.data?.outcome === 'canceled'
      && event.data?.removedCount === 1
      && Array.isArray(event.data?.inserted) && event.data.inserted.length === 0
      && event.data?.start === queuedInsertion.event.data?.start
      && JSON.stringify(event.data?.target) === JSON.stringify(queuedInsertion.event.data?.target),
    'queued official canceled splice')
    expect(queuedCanceled.data?.outcome, 'official queue outcome').toBe('canceled')
    const queuedDiscard = await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4a-inbox-discarded'
      && event.sessionId === sessionId && event.rpcId === queuedRequestId, 'queued inbox discard')
    expect(queuedDiscard.messageId, 'the discarded message is the exact inserted occurrence').toBe(String(queuedAdmitted.id))
    const queuedOutcome = await queuedRaw.pending
    expect(queuedOutcome.ok && queuedOutcome.value.stopReason, 'queued removal reports the clean cancelled terminal').toBe('cancelled')

    writeFileSync(admissionArm, '', { mode: 0o600 })
    const lateText = `po4a-image-late-${String(process.pid)}`
    const lateMatch = (message: Record<string, any>): boolean => messageText(message).includes(lateText)
      && message.content?.some((block: Record<string, any>) => block?.type === 'image')
    const lateRaw = startRawPrompt(view, scene, sessionId, [
      { type: 'text', text: lateText },
      { type: 'image', mimeType: 'image/png', data: latePng.toString('base64') },
    ])
    await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4a-image-admission-held',
      'held image admission')
    await view.notify(acp.methods.agent.session.cancel, { sessionId })
    // A LATER read-only request on the SAME connection proves the earlier
    // inbound cancel notification was already dispatched.
    const listResponse = await view.request(acp.methods.agent.session.list, {})
    expect(listResponse, 'the later roster read answers on the same connection').toBeTypeOf('object')
    releaseBarrier(admissionRelease)
    const lateAdmission = await fixtureHelpers.waitForC1WorkEvent(workRoot,
      event => event.kind === 'po4a-image-admission-released' && event.imageCount === 1,
      'late real Store admission completion')
    expect(lateAdmission.imageCount, 'the held saveImages call completed').toBe(1)
    const lateInsertion = await waitForInsertion(scene, sessionId, lateRaw.start, lateMatch, 'late image prompt')
    const lateAdmitted = lateInsertion.admitted
    const lateRequestId = String(lateAdmitted.source.rpcId)
    const lateImage = (lateAdmitted.content as Record<string, any>[]).find(block => block?.type === 'image')!
    assertDurableImage(lateImage, latePng, 'late inserted image')
    const lateCanceled = await scene.waitForSessionEvent(sessionId, lateRaw.start, event => event.type === 'agent/inbox/spliced'
      && event.data?.outcome === 'canceled'
      && event.data?.removedCount === 1
      && Array.isArray(event.data?.inserted) && event.data.inserted.length === 0
      && event.data?.start === lateInsertion.event.data?.start
      && JSON.stringify(event.data?.target) === JSON.stringify(lateInsertion.event.data?.target),
    'late image official canceled splice')
    expect(lateCanceled.data?.outcome, 'late image queue outcome').toBe('canceled')
    const lateDiscard = await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4a-inbox-discarded'
      && event.sessionId === sessionId && event.rpcId === lateRequestId, 'late image inbox discard')
    expect(lateDiscard.messageId, 'the late inserted occurrence is the exact canceled message').toBe(String(lateAdmitted.id))
    const lateOutcome = await lateRaw.pending
    expect(lateOutcome.ok && lateOutcome.value.stopReason, 'the late image prompt reports the cancelled terminal').toBe('cancelled')

    releaseBarrier(tuiHold)
    await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'po4a-tui-turn-released'
      && event.sessionId === sessionId, 'released held TUI Turn')
    const tuiTurnEnd = await scene.waitForSessionEvent(sessionId, tuiHoldStart,
      event => event.type === 'turn/end' && event.data?.turn === tuiHeldTurn, 'held TUI Turn completion')
    expect(tuiTurnEnd.data?.reason?.kind, 'the TUI Turn completed normally').toBe('completed')
    await tui.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === sessionId,
      'the TUI still owns the Session')

    // ── I6: a returned-but-held receipt across close, then one load ─────────
    const i6Start = scene.sessionEvents(sessionId)?.length ?? 0
    rmSync(uploadHold, { force: true })
    const holdBytes = deterministicFileBytes(943, 1024 + 5)
    const heldRaw = startRawPrompt(view, scene, sessionId, [
      { type: 'text', text: 'po4e:a5-held' },
      { type: 'resource', resource: { uri: 'file:///held/hold.bin', blob: holdBytes.toString('base64') } },
    ])
    const heldUpload = await waitForUploadEvent(workRoot, 'po4e-upload-held',
      event => event.sessionId === sessionId, 'held real upload')
    let closeResolved = false
    const closeAttempt = view.request(acp.methods.agent.session.close, { sessionId }).then(
      value => {
        closeResolved = true
        return { ok: true as const, value }
      },
      error => {
        closeResolved = true
        return { ok: false as const, error }
      },
    )
    const closeList = await view.request(acp.methods.agent.session.list, {})
    expect(closeList, 'the close handler was entered before the later list response').toBeTypeOf('object')
    expect(closeResolved, 'the close still waits for the held original upload').toBe(false)
    releaseBarrier(uploadHold)
    const closeSettled = await closeAttempt
    expect(closeSettled.ok, 'session/close settles successfully after the held upload returns').toBe(true)
    if (!closeSettled.ok) throw closeSettled.error
    expect(closeSettled.value, 'session/close is the standard empty object').toEqual({})
    const heldOutcome = await heldRaw.pending
    expect(heldOutcome.ok && heldOutcome.value.stopReason, 'the closed held prompt reports the cancelled terminal').toBe('cancelled')
    const heldRetire = await waitForUploadEvent(workRoot, 'po4e-retire',
      event => event.sessionId === sessionId && event.receiptIds?.includes(heldUpload.receiptId),
      'late receipt cleanup after close')
    expect(heldRetire.liveAfter, 'the late receipt is retired by exact id').toEqual([false])
    expect(heldRetire.receiptIds, 'the late receipt retirement names the exact returned receipt')
      .toEqual([heldUpload.receiptId])

    const loadFrom = view.updates().length
    const loaded = await view.request(acp.methods.agent.session.load, { sessionId, cwd: workspace, mcpServers: [] })
    expect(loaded, 'session/load returns a real attach object').not.toBeNull()
    expect(Array.isArray(loaded), 'session/load is never an array').toBe(false)
    const loadUpdates = view.updates().slice(loadFrom)
    expect(loadUpdates.every(update => update.sessionId === sessionId),
      'every load replay update belongs to the exact Session').toBe(true)
    const loadResources = resourceOccurrencesOf(loadUpdates)
    expect(loadResources, 'load replays exactly the one ACP-authored user file').toHaveLength(1)
    const loadedResource = loadResources[0]!
    expect(loadedResource.update.sessionUpdate, 'the loaded file is a standard user message chunk')
      .toBe('user_message_chunk')
    expect(loadedResource.update.messageId, 'the loaded file uses the exact durable message id')
      .toBe(filePrompt.durable.id)
    const loadedContent = loadedResource.content
    expect(loadedContent.resource.uri, 'canonical opaque attachment URI')
      .toBe(`dsh-attachment://sha256/${hash(fileBytes)}/${encodeURIComponent('报告 1 (file).bin')}`)
    expect(Object.hasOwn(loadedContent.resource, 'mimeType'), 'no guessed generic-file MIME').toBe(false)
    const loadedBytes = Buffer.from(loadedContent.resource.blob, 'base64')
    expect(loadedContent.resource.blob, 'canonical loaded Base64').toBe(loadedBytes.toString('base64'))
    expect(loadedBytes.byteLength, 'loaded file bytes').toBe(fileBytes.byteLength)
    expect(hash(loadedBytes), 'loaded file digest').toBe(hash(fileBytes))

    const fenceText = `input-after-load-${String(process.pid)}`
    const fence = await startCommittedPrompt(scene, view, sessionId, [{ type: 'text', text: fenceText }],
      message => messageText(message) === fenceText, 'post-load fence')
    const fenceTurn = claimedTurn(scene, sessionId, fence.start, String(fence.durable.id), 'post-load fence')
    await finishCompletedPrompt(scene, sessionId, fence, fenceTurn, 'post-load fence')
    const i6Events = scene.sessionEvents(sessionId)!.slice(i6Start)
    const i6Authored = i6Events
      .filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
    expect(i6Authored.map(event => userText(event)), 'the held/closed prompt left no durable authored insertion')
      .toEqual([fenceText])
    const i6Inserted = i6Events.flatMap(event => event.type === 'agent/inbox/spliced'
      && Array.isArray(event.data?.inserted) ? event.data.inserted as Record<string, any>[] : [])
      .filter(message => message?.source?.kind === 'user')
    expect(i6Inserted.map(message => contentText(message.content)),
      'the closed held prompt left no hidden user insertion').toEqual([fenceText])
    const allEvents = scene.sessionEvents(sessionId) ?? []
    for (const [rpcId, canceled] of [
      [queuedRequestId, queuedCanceled],
      [lateRequestId, lateCanceled],
    ] as const) {
      expect(allEvents.some(event => event.type === 'user/message' && event.data?.source?.rpcId === rpcId),
        `the canceled occurrence ${rpcId} was never committed as user/message after the real terminal`).toBe(false)
      const insertIndex = allEvents.findIndex(event => event.type === 'agent/inbox/spliced'
        && Array.isArray(event.data?.inserted)
        && event.data.inserted.some((message: Record<string, any>) => message?.source?.rpcId === rpcId))
      expect(insertIndex, `the observed insertion for ${rpcId} is durable`).toBeGreaterThanOrEqual(0)
      const canceledIndex = allEvents.findIndex((event, index) => index > insertIndex
        && event.type === 'agent/inbox/spliced'
        && event.data?.outcome === 'canceled'
        && event.data?.start === canceled.data?.start
        && JSON.stringify(event.data?.target) === JSON.stringify(canceled.data?.target))
      expect(canceledIndex, `the exact canceled splice for ${rpcId} is durable`).toBeGreaterThanOrEqual(0)
      expect(allEvents.slice(canceledIndex + 1).some(event => event.type === 'agent/inbox/spliced'
        && Array.isArray(event.data?.inserted)
        && event.data.inserted.some((message: Record<string, any>) => message?.source?.rpcId === rpcId)),
      `the canceled occurrence ${rpcId} was never reinserted after its cancellation`).toBe(false)
    }
    await tui.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === sessionId
      && record.surfaceMounted === true && record.transport === 'connected', 'the original TUI Session is unchanged')
    const rawInputNotifications = decoded.filter(record => record.method !== undefined)
    const typedInputUpdates = view.updates()
    expect(rawInputNotifications.length, 'every typed input update has one decoded notification')
      .toBe(typedInputUpdates.length)
    for (let index = 0; index < rawInputNotifications.length; index += 1) {
      const raw = rawInputNotifications[index]!
      const typed = typedInputUpdates[index]!
      expect(raw.method, 'the complete raw input observation carries only standard session updates')
        .toBe(acp.methods.client.session.update)
      expect(raw.sessionId, 'raw and typed input Session identities agree').toBe(typed.sessionId)
      expect(typed.sessionId, 'every raw input notification belongs to the exact Session').toBe(sessionId)
      expect(raw.sessionUpdate, 'raw and typed input update kinds agree').toBe(typed.update.sessionUpdate)
    }
    expect(decoded.some(record => record.leaksReportBody || record.leaksPrivateBody),
      'no decoded input notification carried the Host report or private file body').toBe(false)
    const finalStatus = await scene.hostStatus(host)
    expect(finalStatus.localHost?.hostPid, 'the Host process is unchanged').toBe(hostPid)
    expect(finalStatus.localHost?.instanceId, 'the Host instance is unchanged').toBe(hostIdentity.instanceId)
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
    if (barrierPaths !== undefined) {
      try {
        rmSync(barrierPaths.admissionArm, { force: true })
      } catch (error) {
        cleanupErrors.push(new Error(`input admission arm removal: ${error instanceof Error ? error.message : String(error)}`, { cause: error }))
      }
      for (const path of [barrierPaths.admissionRelease, barrierPaths.uploadHold, barrierPaths.tuiHold]) {
        try {
          writeFileSync(path, 'release\n', { mode: 0o600 })
        } catch (error) {
          cleanupErrors.push(new Error(`input barrier release ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }))
        }
      }
    }
    const currentView = view
    const currentCarrier = carrier
    const currentTui = tui
    if (currentView !== undefined) await runCleanup('input View close', () => currentView.close())
    if (currentCarrier !== undefined) await runCleanup('input carrier close', () => currentCarrier.close())
    const currentPeer = peer
    if (currentPeer !== undefined) await runCleanup('input peer finalize', () => scene.finishEntry(currentPeer))
    if (currentTui !== undefined && !currentTui.closed) {
      await runCleanup('input TUI composer readiness', () => waitForComposerSeat(currentTui, 'input TUI cleanup'))
      await runCleanup('input TUI graceful exit', () => currentTui.exitGracefully())
      await runCleanup('input TUI close', async () => {
        const exit = await currentTui.close()
        if (exit.code !== 0 || exit.signal !== null) throw new Error(`native exit ${JSON.stringify(exit)}`)
      })
    }
    await runCleanup('input Scene dispose', () => scene.dispose())
    if (primary !== undefined) {
      if (cleanupErrors.length > 0) {
        throw new AggregateError([primary, ...cleanupErrors], 'ACP input failure and cleanup failures')
      }
    } else if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'ACP input cleanup failures')
    }
  }
})
