import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { renameSync, statSync, symlinkSync, utimesSync } from 'node:fs'
import { rm, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'vitest'
import { promisify } from 'node:util'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { admitDraftFiles } from '../../src/app/submission/direct-file-admission.ts'
import { FILE_STREAM_CHUNK_BYTES } from '../../src/client/media/attachment/file-stream.ts'
import { FileInputError } from '../../src/domain/media/errors.ts'
import { probeAttachment } from '../../src/client/media/attachment/intake.ts'
import { streamDraftFile } from '../../src/client/media/attachment/file-stream.ts'
import { expandAttachmentPlaceholders } from '../../src/client/media/attachment/placeholder.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'

const execFileAsync = promisify(execFile)

test('a supported raster signature stays on the image path', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-attachment-')
  const path = join(root, 'broken.png')
  await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const result = await probeAttachment('broken.png', root)
  assert.deepEqual(result, { kind: 'image', path, mediaType: 'image/png' })
})

test('a symlinked attachment is canonicalized to its target, and a non-file target is refused', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-attachment-link-')
  const target = join(root, 'report.pdf')
  await writeFile(target, Buffer.from('%PDF-1.7\nbody'))
  const link = join(root, 'link.pdf')
  symlinkSync(target, link)
  const probe = await probeAttachment('./link.pdf', root)
  assert.equal(probe.kind, 'file')
  if (probe.kind === 'file') {
    // The existing return contract is the REAL target, including its display
    // name: the Client must never key a draft on the symlink spelling, or a
    // later rename of the link would look like a different file.
    assert.equal(probe.path, target)
    assert.equal(probe.name, 'report.pdf')
    const targetStats = statSync(target, { bigint: true })
    assert.equal(probe.fingerprint.ino, targetStats.ino)
    assert.equal(probe.byteLength, 13)
    assert.equal(probe.fingerprint.size, 13n)
  }
  // A symlink to a directory resolves to a non-regular target and is refused.
  const directory = join(root, 'directory')
  await import('node:fs/promises').then(fs => fs.mkdir(directory))
  const directoryLink = join(root, 'dir-link')
  symlinkSync(directory, directoryLink)
  await assert.rejects(
    probeAttachment('./dir-link', root),
    (error: unknown) => error instanceof FileInputError && /Not a regular file/u.test(error.message),
  )
})

test('a renamed/recreated source is refused by device+inode identity, not by path text', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-attachment-swap-')
  const path = join(root, 'report.pdf')
  const bytes = Buffer.from('%PDF-1.7\nbody')
  await writeFile(path, bytes)
  const mtime = 1_700_000_000
  utimesSync(path, mtime, mtime)
  const probe = await probeAttachment('report.pdf', root)
  assert.equal(probe.kind, 'file')
  if (probe.kind !== 'file') return
  const store = new DraftFileStore()
  const draft = store.add({
    name: probe.name,
    byteLength: probe.byteLength,
    source: { type: 'path', path: probe.path, fingerprint: probe.fingerprint },
  })
  // Move the original away and recreate the SAME path with the SAME bytes and
  // mtime: only the device/inode identity can tell them apart. A path-text or
  // size/mtime check would accept the replacement.
  renameSync(path, `${path}.moved`)
  await writeFile(path, bytes)
  utimesSync(path, mtime, mtime)
  const replacement = statSync(path, { bigint: true })
  assert.equal(replacement.dev, probe.fingerprint.dev)
  assert.equal(replacement.size, probe.fingerprint.size)
  assert.equal(replacement.mtimeNs, probe.fingerprint.mtimeNs)
  assert.notEqual(replacement.ino, probe.fingerprint.ino)
  const stream = streamDraftFile(draft)
  await assert.rejects(
    (async () => { for await (const _chunk of stream) { /* drain */ } })(),
    (error: unknown) => error instanceof FileInputError && /File changed since it was attached/u.test(error.message),
  )
})

test.skipIf(process.platform === 'win32')('probeAttachment rejects a FIFO without opening a blocking reader', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-attachment-')
  const path = join(root, 'pipe')
  await execFileAsync('mkfifo', [path])
  await assert.rejects(
    probeAttachment(path, root),
    (error: unknown) => error instanceof FileInputError && error.message === 'Not a regular file: pipe',
  )
})

test('generic drafts use exact mixed placeholders without retaining file bytes', () => {
  const images = new DraftImageStore()
  const image = images.add({
    bytes: new Uint8Array([1]),
    mediaType: 'image/png',
    width: 1,
    height: 1,
  })
  const files = new DraftFileStore()
  const file = files.add({
    name: 'a @ private report.pdf',
    byteLength: 12_345,
    source: {
      type: 'path',
      path: '/tmp/report.pdf',
      fingerprint: { dev: 1n, ino: 2n, size: 12_345n, mtimeNs: 3n },
    },
  })
  assert.equal(file.placeholder, '[file #1 (12.1 KiB)]')
  assert.equal('bytes' in file, false)
  const segments = expandAttachmentPlaceholders(`left ${file.placeholder} ${image.placeholder} right`, images, files)
  assert.deepEqual(segments.map(segment => segment.type), ['text', 'file', 'text', 'image', 'text'])
  const stale = expandAttachmentPlaceholders(`[file #1 (99 B)]`, images, files)
  assert.deepEqual(stale, [{ type: 'text', text: '[file #1 (99 B)]' }])
})

test('file mutation before or during streaming rejects and never completes admission', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-attachment-')
  const path = join(root, 'mutable.bin')
  await writeFile(path, Buffer.alloc(FILE_STREAM_CHUNK_BYTES * 2, 1))
  const probe = await probeAttachment(path, root)
  assert.equal(probe.kind, 'file')
  if (probe.kind !== 'file') return
  const files = new DraftFileStore()
  const draft = files.add({
    name: probe.name,
    byteLength: probe.byteLength,
    source: { type: 'path', path: probe.path, fingerprint: probe.fingerprint },
  })
  await writeFile(path, Buffer.alloc(3, 2))
  await assert.rejects(
    admitDraftFiles([draft], { saveFileStream: async ({ data }) => {
      for await (const _chunk of data) { /* consume */ }
      return { attachmentId: 'sha256:changed', name: draft.name, bytes: 3 }
    } }),
    (error: unknown) => error instanceof FileInputError && error.message.includes('changed since it was attached'),
  )

  await writeFile(path, Buffer.alloc(FILE_STREAM_CHUNK_BYTES * 2, 1))
  const secondProbe = await probeAttachment(path, root)
  assert.equal(secondProbe.kind, 'file')
  if (secondProbe.kind !== 'file') return
  const second = files.add({
    name: secondProbe.name,
    byteLength: secondProbe.byteLength,
    source: { type: 'path', path: secondProbe.path, fingerprint: secondProbe.fingerprint },
  })
  await assert.rejects(
    admitDraftFiles([second], { saveFileStream: async ({ data }) => {
      let first = true
      for await (const _chunk of data) {
        if (first) {
          first = false
          await truncate(path, 1)
        }
      }
      return { attachmentId: 'sha256:changed', name: second.name, bytes: 1 }
    } }),
    (error: unknown) => error instanceof FileInputError && error.message.includes('changed since it was attached'),
  )
})

test.skipIf(process.platform === 'win32')('stream admission rejects a path replaced with a FIFO before opening it', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-attachment-')
  const path = join(root, 'mutable.bin')
  await writeFile(path, Buffer.from('original'))
  const probe = await probeAttachment(path, root)
  assert.equal(probe.kind, 'file')
  if (probe.kind !== 'file') return
  const files = new DraftFileStore()
  const draft = files.add({
    name: probe.name,
    byteLength: probe.byteLength,
    source: { type: 'path', path: probe.path, fingerprint: probe.fingerprint },
  })
  await rm(path)
  await execFileAsync('mkfifo', [path])
  await assert.rejects(
    admitDraftFiles([draft], {
      saveFileStream: async ({ data }) => {
        for await (const _chunk of data) { /* consume */ }
        return { attachmentId: 'sha256:unexpected', name: draft.name, bytes: draft.byteLength }
      },
    }),
    (error: unknown) => error instanceof FileInputError && error.message.includes('changed since it was attached'),
  )
})

test('a sparse generic file larger than the image resident cap is admitted as metadata', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-attachment-')
  const path = join(root, 'sparse.tar')
  const size = 64 * 1024 * 1024 + 1
  await writeFile(path, new Uint8Array())
  await truncate(path, size)
  const result = await probeAttachment(path, root)
  assert.equal(result.kind, 'file')
  if (result.kind === 'file') {
    assert.equal(result.byteLength, size)
    assert.equal(result.fingerprint.size, BigInt(size))
    assert.equal(result.path, path)
    assert.equal(result.name, 'sparse.tar')
  }
})
