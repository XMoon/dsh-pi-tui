/**
 * Split-process business anchor: Client-local file and image uploads through
 * prompt `/attach`, `/image`, and changed-source refusal, verified against the
 * official Host Attachment Store readback.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import zlib from 'node:zlib'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  splitComposerRegion,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

type WorkEvent = Record<string, any>

const { waitForC1WorkEvent } = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  waitForC1WorkEvent(
    root: string,
    predicate: (event: WorkEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<WorkEvent>
}

function splitFrame(frame: string): { composer: string; below: string } {
  return splitComposerRegion(frame) ?? { composer: '', below: '' }
}

/** Whether a Client-local path completion list is painted below the editor. */
function hasPathCompletion(frame: string): boolean {
  return splitFrame(frame).below.split('\n').some(line => line.trimStart().startsWith('→ '))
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
      throw new Error(`${label}: condition not met within ${String(timeoutMs)}ms; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

function deterministicBytes(seed: number, length = 8 * 1024 * 1024): Buffer {
  const bytes = Buffer.alloc(length)
  for (let index = 0; index < length; index += 1) bytes[index] = (index * 31 + seed) % 251
  return bytes
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return ~crc
}

function deterministicPng(seed: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(data.length, 0)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body) >>> 0, 0)
    return Buffer.concat([head, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.from([0, (seed >>> 0) & 0xff, (seed >>> 8) & 0xff, (seed >>> 16) & 0xff])
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function requestAttachmentProbe(probeDir: string, sessionId: string, marker: string): void {
  const tmpPath = join(probeDir, `request-${marker}.tmp`)
  const finalPath = join(probeDir, `request-${marker}.json`)
  writeFileSync(tmpPath, JSON.stringify({ sessionId, marker }), { mode: 0o600 })
  renameSync(tmpPath, finalPath)
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: Record<string, any>) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: Record<string, any>) => String(block.text))
    .join('')
}

function findMarkerUserMessages(
  scene: SplitProcessScene,
  sessionId: string,
  marker: string,
): SessionEvent[] {
  return (scene.sessionEvents(sessionId) ?? []).filter(
    event => event.type === 'user/message' && contentText((event.data as Record<string, any>)?.content).includes(marker),
  )
}

function markerInDurableInbox(
  scene: SplitProcessScene,
  sessionId: string,
  marker: string,
): boolean {
  return (scene.sessionEvents(sessionId) ?? []).some(event => {
    if (event.type !== 'agent/inbox/spliced') return false
    const inserted = (event.data as Record<string, any>)?.inserted
    return Array.isArray(inserted) && inserted.some((msg: Record<string, any>) => contentText(msg?.content).includes(marker))
  })
}

async function waitForCompletedAttachmentTurn(
  scene: SplitProcessScene,
  sessionId: string,
  afterIndex: number,
  marker: string,
  kind: 'file' | 'image',
  label: string,
): Promise<{ event: SessionEvent; block: Record<string, any>; text: string }> {
  const userEvent = await scene.waitForSessionEvent(
    sessionId,
    afterIndex,
    event => {
      if (event.type !== 'user/message') return false
      const data = event.data as Record<string, any> | undefined
      if (data?.source?.kind !== 'user' || !Array.isArray(data.content)) return false
      if (!contentText(data.content).includes(marker)) return false
      return data.content.some(
        (candidate: Record<string, any>) => candidate?.type === kind && candidate.attachment?.attachmentId !== undefined,
      )
    },
    `${label}: durable ${kind} user/message`,
  )
  const userSeq = userEvent.seq
  expect(userSeq, `${label}: durable user sequence`).toBeTypeOf('number')
  const eventsAtUser = scene.sessionEvents(sessionId) ?? []
  const turnStart = eventsAtUser
    .filter(event => event.type === 'turn/start'
      && typeof (event.data as Record<string, any>)?.turn === 'number'
      && typeof event.seq === 'number'
      && event.seq < userSeq!)
    .at(-1)
  expect(turnStart, `${label}: enclosing turn/start before user/message`).toBeDefined()
  const turn = (turnStart!.data as Record<string, any>).turn as number
  const endedBeforeUser = eventsAtUser.some(event => event.type === 'turn/end'
    && (event.data as Record<string, any>)?.turn === turn
    && typeof event.seq === 'number'
    && event.seq <= userSeq!)
  expect(endedBeforeUser, `${label}: enclosing turn ${String(turn)} already ended before user/message`).toBe(false)
  const assistantEvent = await scene.waitForSessionEvent(
    sessionId,
    0,
    event => event.type === 'assistant/message'
      && (event.data as Record<string, any>)?.turn === turn
      && typeof event.seq === 'number'
      && event.seq > userSeq!,
    `${label}: assistant/message for turn ${String(turn)} after user/message`,
  )
  const assistantSeq = assistantEvent.seq!
  await scene.waitForSessionEvent(
    sessionId,
    0,
    event => event.type === 'turn/end'
      && (event.data as Record<string, any>)?.turn === turn
      && (event.data as Record<string, any>)?.reason?.kind === 'completed'
      && typeof event.seq === 'number'
      && event.seq > assistantSeq,
    `${label}: turn/end completed for turn ${String(turn)} after assistant/message`,
  )
  const data = userEvent.data as Record<string, any>
  const block = (data.content as Record<string, any>[]).find(
    candidate => candidate?.type === kind && candidate.attachment?.attachmentId !== undefined,
  )!
  return { event: userEvent, block, text: contentText(data.content) }
}

async function stageAttachment(
  client: SplitProcessClient,
  command: '/attach' | '/image',
  filePath: string,
  placeholderKind: 'file' | 'image',
  label: string,
): Promise<string> {
  await waitForFrame(client, frame => splitFrame(frame).composer.includes('❯'), `${label}: composer ready`)
  const draft = `${command} ${filePath}`
  await client.type(draft)
  await waitForFrame(client, frame => {
    const [first, ...continuations] = splitFrame(frame).composer.split('\n').map(line => line.trimEnd())
    // These fixture paths are single tokens. The editor may wrap the token
    // after the command and across several indented display rows.
    return (first === `❯ ${draft}` && continuations.length === 0)
      || (first === `❯ ${command}` && continuations.length > 0
        && continuations.every(line => line.startsWith('  '))
        && continuations.map(line => line.slice(2)).join('') === filePath)
  }, `${label}: typed ${command}`)
  // Typing a Client-local path opens the path-completion list below the
  // editor; Enter from that menu accepts the completion instead of submitting
  // the command. Wait for the suggestion row, dismiss it through the editor's
  // autocomplete-cancel path, then submit the exact draft.
  await waitForFrame(client, frame => hasPathCompletion(frame), `${label}: path completion`)
  await client.press('Escape')
  await waitForFrame(client, frame => {
    if (hasPathCompletion(frame)) return false
    const [first, ...continuations] = splitFrame(frame).composer.split('\n').map(line => line.trimEnd())
    return (first === `❯ ${draft}` && continuations.length === 0)
      || (first === `❯ ${command}` && continuations.length > 0
        && continuations.every(line => line.startsWith('  '))
        && continuations.map(line => line.slice(2)).join('') === filePath)
  }, `${label}: dismissed path completion`)
  await client.press('Enter')
  const pattern = placeholderKind === 'image' ? /\[image #\d+ \([^)]+\)\]/u : /\[file #\d+ \([^)]+\)\]/u
  const frame = await waitForFrame(
    client,
    candidate => pattern.test(splitFrame(candidate).composer),
    `${label}: staged ${placeholderKind} placeholder`,
    30_000,
  )
  const match = splitFrame(frame).composer.match(pattern)
  expect(match, `${label}: missing staged placeholder`).not.toBeNull()
  return match![0]
}

async function disposeScene(scene: SplitProcessScene, primary: unknown): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], 'client-file-upload failed and Scene cleanup also failed')
    }
    throw cleanupError
  }
}

async function holdForSignalProbe(scene: SplitProcessScene, client: SplitProcessClient, point: string): Promise<void> {
  const state = await client.state()
  await scene.report('process-probe-point', {
    point,
    workerPid: process.pid,
    clientId: client.clientId,
    clientSessionId: client.sessionId,
    hostPid: client.ready.hostPid,
    hostInstanceId: client.ready.instanceId,
    businessPids: state.businessPids,
    shellPid: state.shellPid,
  })
  await new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`${point} probe checkpoint timed out: no external signal arrived`)), 120_000)
  })
}

test('uploads Client file and image bytes to Host Attachment Store and refuses changed sources', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const hostWorkspace = join(scene.workDir, 'file-upload-workspace')
    const clientAHome = join(scene.workDir, 'upload-client-a-home')
    const clientACwd = join(scene.workDir, 'upload-client-a-cwd')
    for (const dir of [hostWorkspace, clientAHome, clientACwd]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    const canonicalHostWorkspace = realpathSync(hostWorkspace)
    const canonicalClientACwd = realpathSync(clientACwd)
    expect(canonicalClientACwd).not.toBe(canonicalHostWorkspace)

    // Deterministic 8MiB Client file + same-named Host poison
    const sharedFileName = 'client-upload-report.bin'
    const clientASource = deterministicBytes(7, 8 * 1024 * 1024)
    const clientASha256 = createHash('sha256').update(clientASource).digest('hex')
    const hostPoison = deterministicBytes(193, 8 * 1024 * 1024)
    const hostPoisonSha256 = createHash('sha256').update(hostPoison).digest('hex')
    expect(clientASha256).not.toBe(hostPoisonSha256)
    const clientAPath = join(canonicalClientACwd, sharedFileName)
    writeFileSync(clientAPath, clientASource, { mode: 0o600 })
    writeFileSync(join(canonicalHostWorkspace, sharedFileName), hostPoison, { mode: 0o600 })

    // Valid deterministic PNG
    const pngBytes = deterministicPng(0x46_34_50_4e)
    const pngSha256 = createHash('sha256').update(pngBytes).digest('hex')
    const pngPath = join(canonicalClientACwd, 'client-upload-shot.png')
    writeFileSync(pngPath, pngBytes, { mode: 0o600 })

    // Changed-source 256KiB file
    const changedPath = join(canonicalClientACwd, 'client-changed-source.bin')
    writeFileSync(changedPath, deterministicBytes(11, 256 * 1024), { mode: 0o600 })

    if (process.env.SPLIT_VITEST_PROCESS_PROBE_POINT === 'fallback-host-ready') {
      // Probe-only path: no explicit Host; the fallback Host is captured and held for external SIGKILL.
      const fallbackHome = join(scene.workDir, 'upload-fallback-home')
      mkdirSync(fallbackHome, { recursive: true, mode: 0o700 })
      const client = await scene.startClient({ label: 'upload-fallback', cwd: clientACwd, home: fallbackHome })
      throw new Error(`the fallback-host-ready probe returned a Client without an external kill: ${client.clientId}`)
    }

    const host = await scene.startHost({ scenario: 'client-file-upload' })
    expect(host.workloadRoot).toBeTypeOf('string')
    const probeDir = join(host.workloadRoot!, 'attachment-probe')
    const hostPid = host.ready.localHost?.hostPid
    const hostInstanceId = host.ready.localHost?.instanceId

    const seeded = await waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'f4-host-session-created' && event.sessionId === 'file-upload-session',
      'file-upload Host seeded Session',
    )
    expect(seeded.cwd).toBe(canonicalHostWorkspace)
    const sessionA = String(seeded.sessionId)

    const clientA = await scene.startClient({
      label: 'upload-client-a',
      cwd: clientACwd,
      home: clientAHome,
      sessionId: sessionA,
    })
    expect(clientA.ready.hostPid).toBe(hostPid)
    expect(clientA.ready.instanceId).toBe(hostInstanceId)
    await clientA.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === sessionA,
      'client A mounted seeded Session',
    )

    if (process.env.SPLIT_VITEST_PROCESS_PROBE_POINT === 'clients-ready'
      || process.env.SPLIT_VITEST_PROCESS_PROBE_POINT === 'process-main-signal') {
      const probeHome = join(scene.workDir, 'upload-probe-b-home')
      const probeCwd = join(scene.workDir, 'upload-probe-b-cwd')
      mkdirSync(probeHome, { recursive: true, mode: 0o700 })
      mkdirSync(probeCwd, { recursive: true, mode: 0o700 })
      const probeClientB = await scene.startClient({
        label: 'upload-probe-b',
        cwd: probeCwd,
        home: probeHome,
        sessionId: sessionA,
      })
      await probeClientB.waitForSurfaceStatus(
        record => record.sessionOpen === true && record.openSessionId === sessionA,
        'probe client B mounted seeded Session',
      )
      await holdForSignalProbe(scene, clientA, process.env.SPLIT_VITEST_PROCESS_PROBE_POINT)
    }

    // ── 1. Ordinary prompt with 8MiB `/attach` -> multi-chunk Store readback ─
    const promptMarker = 'UPLOAD_PROMPT_FILE_MARKER'
    const beforePrompt = (scene.sessionEvents(sessionA) ?? []).length
    await stageAttachment(clientA, '/attach', clientAPath, 'file', 'prompt 8MiB attach')
    await clientA.type(` ${promptMarker}`)
    await waitForFrame(clientA, frame => splitFrame(frame).composer.includes(promptMarker), 'prompt file draft marker')
    await clientA.press('Enter')

    const durablePrompt = await waitForCompletedAttachmentTurn(
      scene,
      sessionA,
      beforePrompt,
      promptMarker,
      'file',
      'prompt 8MiB upload',
    )
    expect(findMarkerUserMessages(scene, sessionA, promptMarker)).toHaveLength(1)
    expect(durablePrompt.block.attachment.name).toBe(sharedFileName)
    expect(durablePrompt.block.attachment.bytes).toBe(clientASource.byteLength)

    requestAttachmentProbe(probeDir, sessionA, promptMarker)
    const probePrompt = await waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'f4-file-probe' && event.marker === promptMarker,
      'prompt 8MiB Host Store readback',
      120_000,
    )
    expect(probePrompt.error).toBeUndefined()
    expect(probePrompt.sessionId).toBe(sessionA)
    expect(probePrompt.attachmentId).toBe(durablePrompt.block.attachment.attachmentId)
    expect(probePrompt.name).toBe(sharedFileName)
    expect(probePrompt.refBytes).toBe(clientASource.byteLength)
    expect(probePrompt.bytes).toBe(clientASource.byteLength)
    expect(probePrompt.chunks).toBeGreaterThan(1)
    expect(probePrompt.sha256).toBe(clientASha256)
    expect(probePrompt.sha256).not.toBe(hostPoisonSha256)

    // ── 2. `/image` PNG upload -> official `readImage` readback ─────────────
    const imageMarker = 'UPLOAD_IMAGE_PNG_MARKER'
    const beforeImage = (scene.sessionEvents(sessionA) ?? []).length
    await stageAttachment(clientA, '/image', pngPath, 'image', 'image PNG attach')
    await clientA.type(` ${imageMarker}`)
    await waitForFrame(clientA, frame => splitFrame(frame).composer.includes(imageMarker), 'image draft marker')
    await clientA.press('Enter')

    const durableImage = await waitForCompletedAttachmentTurn(
      scene,
      sessionA,
      beforeImage,
      imageMarker,
      'image',
      'image PNG upload',
    )
    expect(findMarkerUserMessages(scene, sessionA, imageMarker)).toHaveLength(1)
    requestAttachmentProbe(probeDir, sessionA, imageMarker)
    const probeImage = await waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'f4-file-probe' && event.marker === imageMarker,
      'image Host Store readback',
      120_000,
    )
    expect(probeImage.error).toBeUndefined()
    expect(probeImage.sessionId).toBe(sessionA)
    expect(durableImage.block.attachment.attachmentId).toBe(`sha256:${String(probeImage.sha256)}`)
    expect(probeImage.mediaType).toBe('image/png')
    expect(probeImage.pngSignature).toBe(true)
    expect(probeImage.width).toBe(1)
    expect(probeImage.height).toBe(1)
    expect(probeImage.bytes).toBe(probeImage.refBytes)
    expect(probeImage.bytes).toBe(pngBytes.byteLength)
    expect(probeImage.sha256).toBe(pngSha256)

    // ── 3. Changed source refusal ───────────────────────────────────────────
    const changedMarker = 'UPLOAD_CHANGED_SOURCE_MARKER'
    await stageAttachment(clientA, '/attach', changedPath, 'file', 'changed-source attach')
    await clientA.type(` ${changedMarker}`)
    await waitForFrame(clientA, frame => splitFrame(frame).composer.includes(changedMarker), 'changed-source draft ready')
    writeFileSync(changedPath, Buffer.alloc(3, 9), { mode: 0o600 })
    await clientA.press('Enter')

    await waitForFrame(clientA, frame => frame.includes('changed since it was attached'), 'changed-source refusal')
    await waitForFrame(
      clientA,
      frame => splitFrame(frame).composer.includes('[file #') && splitFrame(frame).composer.includes(changedMarker),
      'changed-source restored draft',
    )
    expect(findMarkerUserMessages(scene, sessionA, changedMarker)).toHaveLength(0)
    expect(markerInDurableInbox(scene, sessionA, changedMarker)).toBe(false)
    await clientA.press('Ctrl+U')
    await waitForFrame(clientA, frame => !splitFrame(frame).composer.includes('[file #'), 'changed-source draft cleared')

    // Final occurrence and changed-source cuts
    expect(findMarkerUserMessages(scene, sessionA, promptMarker)).toHaveLength(1)
    expect(findMarkerUserMessages(scene, sessionA, imageMarker)).toHaveLength(1)
    expect(findMarkerUserMessages(scene, sessionA, changedMarker)).toHaveLength(0)
    expect(markerInDurableInbox(scene, sessionA, changedMarker)).toBe(false)

    await clientA.exitGracefully()
    const statusAfter = await scene.hostStatus(host)
    expect(statusAfter.localHost?.hostPid).toBe(hostPid)
    expect(statusAfter.localHost?.instanceId).toBe(hostInstanceId)
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})
