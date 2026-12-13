import { strict as assert } from 'node:assert'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import type { FileAttachmentStoreLike } from '../../src/app/submission/direct-file-admission.ts'
import { FileInputError } from '../../src/domain/media/errors.ts'
import { probeAttachment } from '../../src/client/media/attachment/intake.ts'
import { FILE_STREAM_CHUNK_BYTES } from '../../src/client/media/attachment/file-stream.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { draftHasAttachments } from '../../src/client/media/draft-attachments.ts'
import { prepareUserMessage, type DirectPrepareInputDeps } from '../../src/app/submission/direct-message-preparation.ts'
import type { AttachmentsLike } from '../../src/app/submission/direct-image-admission.ts'
import type { ImageAttachmentRefLike } from '../../src/domain/media/types.ts'
import type { LlmLike } from '../../src/app/submission/direct-image-capability.ts'

const imageLimits = {
  maxImageBytes: 20 * 1024 * 1024,
  maxImagesPerMessage: 4,
  maxMessageImageBytes: 200 * 1024 * 1024,
  maxImagePixels: 64_000_000,
  maxImageDimension: 8192,
  mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const,
}

function deps(attachments: AttachmentsLike | undefined): DirectPrepareInputDeps {
  return {
    attachments,
    llm: { async resolveModelInfo() { return { inputModalities: ['text', 'image'] } } } as LlmLike,
    currentModel: () => ({ provider: 'provider', model: 'model' }),
    canonicalizeMentions: async text => text,
  }
}

test('file-only preparation streams a generic draft and skips image capability', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-file-submit-')
  const path = join(root, 'report.pdf')
  const bytes = Buffer.alloc(FILE_STREAM_CHUNK_BYTES * 2 + 17, 7)
  await writeFile(path, bytes)
  const probe = await probeAttachment(path, root)
  assert.equal(probe.kind, 'file')
  if (probe.kind !== 'file') return
  const files = new DraftFileStore()
  const draft = files.add({
    name: probe.name,
    byteLength: probe.byteLength,
    source: { type: 'path', path: probe.path, fingerprint: probe.fingerprint },
  })
  let saved = 0
  const attachments = {
    imageLimits,
    async saveImages() { throw new Error('file-only input must not save images') },
    async saveFileStream({ data }: Parameters<FileAttachmentStoreLike['saveFileStream']>[0]) {
      saved += 1
      const chunks: Uint8Array[] = []
      for await (const chunk of data) {
        assert.ok(chunk.byteLength <= FILE_STREAM_CHUNK_BYTES)
        chunks.push(chunk)
      }
      const stored = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))
      assert.deepEqual(stored, bytes)
      return { attachmentId: 'sha256:file', name: draft.name, bytes: stored.byteLength }
    },
  } as unknown as AttachmentsLike
  assert.equal(draftHasAttachments(draft.placeholder, new DraftImageStore(), files), true)
  const message = await prepareUserMessage(draft.placeholder, new DraftImageStore(), {
    ...deps(attachments),
    fileStore: files,
    llm: { async resolveModelInfo() { throw new Error('file-only input must not probe image capability') } } as LlmLike,
  })
  assert.deepEqual(message.content.map(block => block.type), ['file'])
  assert.equal(saved, 1)
  assert.equal((message.content[0] as { attachment: { bytes: number } }).attachment.bytes, bytes.byteLength)
})

test('mixed preparation preserves text/file/image order and durable references', async (t) => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-file-submit-')
  const path = join(root, 'report.pdf')
  const bytes = Buffer.from('report')
  await writeFile(path, bytes)
  const probe = await probeAttachment(path, root)
  assert.equal(probe.kind, 'file')
  const images = new DraftImageStore()
  const image = images.add({ bytes: new Uint8Array([1]), mediaType: 'image/png', width: 1, height: 1 })
  const files = new DraftFileStore()
  const file = files.add({
    name: probe.name,
    byteLength: probe.byteLength,
    source: { type: 'path', path: probe.path, fingerprint: probe.fingerprint },
  })
  let imageSaves = 0
  let fileSaves = 0
  const attachments = {
    imageLimits,
    async saveImages(inputs: readonly { data: Uint8Array; mediaType: 'image/png' }[]): Promise<readonly ImageAttachmentRefLike[]> {
      imageSaves += 1
      return inputs.map(input => ({ attachmentId: 'sha256:image', mediaType: input.mediaType, bytes: input.data.byteLength, width: 1, height: 1 }))
    },
    async saveFileStream({ data }: Parameters<FileAttachmentStoreLike['saveFileStream']>[0]) {
      fileSaves += 1
      const chunks: Uint8Array[] = []
      for await (const chunk of data) chunks.push(chunk)
      assert.deepEqual(Buffer.concat(chunks), bytes)
      return { attachmentId: 'sha256:file', name: 'report.pdf', bytes: bytes.byteLength }
    },
  } as unknown as AttachmentsLike
  const message = await prepareUserMessage(`A ${file.placeholder} B ${image.placeholder} C`, images, {
    ...deps(attachments),
    fileStore: files,
  }, { requestId: 'rpc-file', clientTimeZone: 'Europe/Paris' })
  assert.deepEqual(message.source, { kind: 'user', rpcId: 'rpc-file', clientTimeZone: 'Europe/Paris' })
  assert.deepEqual(message.content.map(block => block.type), ['text', 'file', 'text', 'image', 'text'])
  assert.deepEqual(message.content.filter(block => block.type === 'file').map(block => block.attachment.attachmentId), ['sha256:file'])
  assert.deepEqual(message.content.filter(block => block.type === 'image').map(block => block.attachment.attachmentId), ['sha256:image'])
  assert.equal(imageSaves, 1)
  assert.equal(fileSaves, 1)
})

test('a file draft without attachment storage fails explicitly', async () => {
  const images = new DraftImageStore()
  const files = new DraftFileStore()
  const file = files.add({
    name: 'report.pdf',
    byteLength: 4,
    source: { type: 'path', path: '/unused/report.pdf', fingerprint: { dev: 1n, ino: 1n, size: 4n, mtimeNs: 1n } },
  })
  await assert.rejects(
    prepareUserMessage(file.placeholder, images, { ...deps(undefined), fileStore: files }),
    (error: unknown) => error instanceof FileInputError && error.message === 'File attachment storage is unavailable.',
  )
})
