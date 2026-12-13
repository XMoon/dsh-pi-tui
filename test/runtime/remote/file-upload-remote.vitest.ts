/**
 * Client-side raw file upload adapter:
 * the official `/api/session/uploadFileBinary` request shape, the two-layer
 * (HTTP + business) response validation, Host metadata extraction and the
 * source/carrier cancellation boundary. The fetch face is a structural
 * stand-in; a real wire proof lives in the split-process lane.
 */

import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { test } from 'vitest'
import { preparePrompt } from '../../../src/app/submission/prepared-prompt.ts'
import { DraftFileStore } from '../../../src/client/media/attachment/file-draft.ts'
import { FILE_STREAM_CHUNK_BYTES } from '../../../src/client/media/attachment/file-stream.ts'
import { probeAttachment } from '../../../src/client/media/attachment/intake.ts'
import {
  createRemoteFileReceiptUploader,
  RemoteFileUploadError,
} from '../../../src/runtime/remote/file-upload-remote.ts'
import type { PreparedFile } from '../../../src/runtime/prepared-prompt.ts'
import { testLifecycle } from '../../support/temp-lifecycle.ts'

/** One prepared Client file with a countable, chunked source. */
function preparedFile(chunks: readonly Uint8Array[]): PreparedFile {
  return {
    name: 'report.bin',
    byteLength: chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
    source: {
      kind: 'client-stream',
      async *open(signal) {
        for (const chunk of chunks) {
          signal.throwIfAborted()
          yield chunk
        }
      },
    },
  }
}

/** Consume the actual request stream before supplying a Host response. */
function fetchOf(response: () => Response): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return async (_input, init = {}) => {
    const reader = (init.body as ReadableStream<Uint8Array>).getReader()
    while (!(await reader.read()).done) { /* drain */ }
    return response()
  }
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

const receipt = {
  ok: true,
  value: {
    receiptId: 'host-receipt-1',
    file: { attachmentId: 'host-file-1', name: 'report.bin', bytes: 5 },
  },
}

test('an HTTP 200 business refusal preserves the official code and message', async () => {
  const uploader = createRemoteFileReceiptUploader(fetchOf(() => jsonResponse({
    ok: false,
    error: { code: 'session/not-found', message: 'session "session-z" not found', details: { sessionId: 'session-z' } },
  })))
  await assert.rejects(
    uploader.upload('session-a', preparedFile([new Uint8Array([1])]), new AbortController().signal),
    (error: unknown) => error instanceof RemoteFileUploadError
      && error.code === 'session/not-found'
      && error.message === 'session "session-z" not found',
  )
})

test('a malformed success payload fails closed instead of fabricating a receipt', async () => {
  for (const payload of [
    { ok: true, value: { receiptId: '', file: { attachmentId: 'a', name: 'n', bytes: 1 } } },
    { ok: true, value: { receiptId: 'r', file: { attachmentId: '', name: 'n', bytes: 1 } } },
    { ok: true, value: { receiptId: 'r', file: { attachmentId: 'a', name: 'n', bytes: -1 } } },
    { ok: true, value: { receiptId: 'r', file: { attachmentId: 'a', name: 'n', bytes: 1.5 } } },
    { ok: true, value: { receiptId: 'r' } },
    { ok: false, error: {} },
  ]) {
    const uploader = createRemoteFileReceiptUploader(fetchOf(() => jsonResponse(payload)))
    await assert.rejects(
      uploader.upload('session-a', preparedFile([new Uint8Array([1])]), new AbortController().signal),
      (error: unknown) => error instanceof RemoteFileUploadError
        && error.code === 'session/prompt-upload-invalid-response',
      JSON.stringify(payload),
    )
  }
})

test('the official raw upload carries the real Client file in bounded chunks with its Unicode display name', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-f4-stream-chunks-')
  const name = '报告 & final.bin'
  const path = join(root, name)
  const source = Buffer.alloc(FILE_STREAM_CHUNK_BYTES * 2 + 17)
  for (let index = 0; index < source.length; index += 1) source[index] = (index + 17) % 251
  writeFileSync(path, source)
  const probe = await probeAttachment(path, root)
  assert.equal(probe.kind, 'file')
  if (probe.kind !== 'file') return
  const files = new DraftFileStore()
  const draft = files.add({
    name: probe.name,
    byteLength: probe.byteLength,
    source: { type: 'path', path: probe.path, fingerprint: probe.fingerprint },
  })
  const prepared = preparePrompt('session-a', `x ${draft.placeholder}`, {
    images: { values: () => [] },
    files,
  })
  const fileSegment = prepared.segments.find(segment => segment.type === 'file')
  assert.ok(fileSegment !== undefined && fileSegment.type === 'file')
  const signal = new AbortController().signal
  const chunkSizes: number[] = []
  let requests = 0
  const uploader = createRemoteFileReceiptUploader(async (input, init = {}) => {
    requests += 1
    const url = new URL(String(input), 'http://dsh.invalid/')
    assert.equal(url.pathname, '/api/session/uploadFileBinary')
    assert.equal(url.searchParams.size, 2)
    assert.equal(url.searchParams.get('sessionId'), 'session-a')
    assert.equal(url.searchParams.get('name'), name)
    assert.equal(init.method, 'POST')
    assert.equal(new Headers(init.headers).get('content-type'), 'application/octet-stream')
    assert.equal((init as { duplex?: unknown }).duplex, 'half')
    assert.equal(init.signal, signal)
    const reader = (init.body as ReadableStream<Uint8Array>).getReader()
    const chunks: Buffer[] = []
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      chunkSizes.push(next.value.byteLength)
      chunks.push(Buffer.from(next.value))
    }
    const body = Buffer.concat(chunks)
    assert.deepEqual(body, source, 'the wire body is the exact Client source bytes')
    return jsonResponse({
      ok: true,
      value: { receiptId: 'chunked-receipt', file: { attachmentId: 'chunked-file', name, bytes: body.byteLength } },
    })
  })
  const uploaded = await uploader.upload('session-a', fileSegment!.file, signal)
  assert.equal(requests, 1)
  assert.deepEqual(uploaded, { receiptId: 'chunked-receipt', file: { attachmentId: 'chunked-file', name, bytes: source.byteLength } })
  assert.ok(chunkSizes.length >= 3, `the stream crosses several source chunks: ${chunkSizes.join(',')}`)
  assert.ok(chunkSizes.every(size => size <= FILE_STREAM_CHUNK_BYTES),
    `every Client source chunk is bounded by FILE_STREAM_CHUNK_BYTES: ${chunkSizes.join(',')}`)
})

test('a source changed after /attach fails locally before the Host upload request', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-f4-upload-changed-')
  const path = join(root, 'changed.bin')
  writeFileSync(path, Buffer.alloc(128, 1))
  const probe = await probeAttachment(path, root)
  assert.equal(probe.kind, 'file')
  if (probe.kind !== 'file') return
  const files = new DraftFileStore()
  const draft = files.add({
    name: probe.name,
    byteLength: probe.byteLength,
    source: { type: 'path', path: probe.path, fingerprint: probe.fingerprint },
  })
  const prepared = preparePrompt('session-a', `x ${draft.placeholder}`, {
    images: { values: () => [] },
    files,
  })
  const fileSegment = prepared.segments.find(segment => segment.type === 'file')
  assert.ok(fileSegment !== undefined && fileSegment.type === 'file')
  writeFileSync(path, Buffer.alloc(3, 2))
  let requests = 0
  const uploader = createRemoteFileReceiptUploader(async () => {
    requests += 1
    return jsonResponse(receipt)
  })
  await assert.rejects(
    uploader.upload('session-a', fileSegment!.file, new AbortController().signal),
    (error: unknown) => error instanceof Error && error.message.includes('changed since it was attached'),
  )
  assert.equal(requests, 0, 'the Host never receives an upload request for an invalidated source')
})

// ── Real-carrier teardown: the request body must be released on early exits ──

async function listenOnLoopback(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return address.port
}

function closeLoopback(server: Server): Promise<void> {
  return new Promise(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })
}

/** One Client source that records its generator finalizer and pulled chunks. */
function trackedSource(chunks: number, gate?: (signal: AbortSignal) => Promise<void>): {
  readonly file: PreparedFile
  closed(): number
  pulled(): number
} {
  let closed = 0
  let pulled = 0
  return {
    file: {
      name: 'tracked.bin',
      byteLength: chunks * 64 * 1024,
      source: {
        kind: 'client-stream',
        async *open(signal) {
          try {
            for (let index = 0; index < chunks; index += 1) {
              signal.throwIfAborted()
              pulled += 1
              yield new Uint8Array(64 * 1024).fill(index)
            }
            await gate?.(signal)
          } finally {
            closed += 1
          }
        },
      },
    },
    closed: () => closed,
    pulled: () => pulled,
  }
}

test('a real HTTP refusal settles with the source iterator closed', async (t) => {
  let requested = false
  const server = createServer((_request, response) => {
    requested = true
    response.writeHead(401)
    response.end('unauthorized')
  })
  t.onTestFinished(() => closeLoopback(server))
  const port = await listenOnLoopback(server)
  const source = trackedSource(8)
  const uploader = createRemoteFileReceiptUploader((input, init) =>
    fetch(new URL(String(input), `http://127.0.0.1:${port}`), init))

  await assert.rejects(
    uploader.upload('session-a', source.file, new AbortController().signal),
    (error: unknown) => error instanceof RemoteFileUploadError && error.code === 'session/prompt-upload-http-failed' && error.message.includes('401'),
  )
  assert.equal(requested, true, 'the real HTTP carrier received the request')
  assert.equal(source.closed(), 1,
    'the Client source finalizer runs even when the carrier refuses the upload')
})

test('a carrier that returns a refusal without consuming or canceling the body still closes the Client source', async () => {
  // Deterministic early-exit carrier: it reads ONE chunk, then returns 401 and
  // never touches the body again. Before the explicit close boundary the
  // generator stayed suspended at its yield (its finally, and the file
  // descriptor, leaked); the Client must own that release.
  const source = trackedSource(8)
  let requests = 0
  const uploader = createRemoteFileReceiptUploader(async (_input, init = {}) => {
    requests += 1
    const reader = (init.body as ReadableStream<Uint8Array>).getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    return new Response('unauthorized', { status: 401 })
  })

  await assert.rejects(
    uploader.upload('session-a', source.file, new AbortController().signal),
    (error: unknown) => error instanceof RemoteFileUploadError && error.code === 'session/prompt-upload-http-failed',
  )
  assert.equal(requests, 1)
  assert.equal(source.closed(), 1,
    'the Client closes the source iterator even though the carrier never canceled the request body')
  assert.ok(source.pulled() < 8, 'the carrier abandoned the body before EOF')
})

test('a carrier cancel racing the upload failure shares one close completion before the refusal settles', async () => {
  let closed = 0
  let releaseGate!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const file: PreparedFile = {
    name: 'racing.bin',
    byteLength: 64 * 1024,
    source: {
      kind: 'client-stream',
      async *open() {
        try {
          yield new Uint8Array(64 * 1024)
          await gate
        } finally {
          closed += 1
        }
      },
    },
  }
  const carrierReturned = Promise.withResolvers<void>()
  let cancelStarted: Promise<void> | undefined
  const uploader = createRemoteFileReceiptUploader(async (_input, init = {}) => {
    const reader = (init.body as ReadableStream<Uint8Array>).getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    // Deliberately NOT awaited: the carrier's cancel runs concurrently with
    // the upload's own failure-path close.
    cancelStarted = reader.cancel('early-refusal')
    carrierReturned.resolve()
    return new Response('unauthorized', { status: 401 })
  })
  let settled = false
  const pending = uploader.upload('session-a', file, new AbortController().signal)
    .finally(() => { settled = true })
  const rejected = assert.rejects(pending, (error: unknown) =>
    error instanceof RemoteFileUploadError && error.code === 'session/prompt-upload-http-failed')
  try {
    await Promise.race([carrierReturned.promise, pending])
    assert.ok(cancelStarted !== undefined, 'the carrier really started its own cancel')
    // Drain the response's runnable continuation while the source remains parked.
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(settled, false,
      'the refusal must not settle while the in-flight source close is still parked')
  } finally {
    releaseGate()
    await rejected
    await cancelStarted
  }
  assert.equal(closed, 1, 'both callers observed the SAME completed close')
})

test('a real carrier that drops the connection still closes the Client source', async (t) => {
  let requested = false
  const server = createServer(request => {
    requested = true
    request.socket.destroy()
  })
  t.onTestFinished(() => closeLoopback(server))
  const port = await listenOnLoopback(server)
  const source = trackedSource(8)
  const uploader = createRemoteFileReceiptUploader((input, init) =>
    fetch(new URL(String(input), `http://127.0.0.1:${port}`), init))

  await assert.rejects(uploader.upload('session-a', source.file, new AbortController().signal))
  assert.equal(requested, true, 'the real carrier received the request before destroying the connection')
  assert.equal(source.closed(), 1, 'a real carrier failure leaves the Client source closed')
})

test('a real abort after the carrier receives source bytes closes the Client source', async (t) => {
  const controller = new AbortController()
  let received = false
  const server = createServer(request => {
    request.once('data', () => {
      received = true
      controller.abort()
    })
  })
  t.onTestFinished(() => closeLoopback(server))
  const port = await listenOnLoopback(server)
  const source = trackedSource(1, signal => new Promise<void>(resolve => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  }))
  const uploader = createRemoteFileReceiptUploader((input, init) =>
    fetch(new URL(String(input), `http://127.0.0.1:${port}`), init))

  await assert.rejects(uploader.upload('session-a', source.file, controller.signal))
  assert.equal(received, true, 'the abort was triggered by real carrier input')
  assert.equal(source.closed(), 1, 'the abort path releases the Client source through the same close boundary')
})
