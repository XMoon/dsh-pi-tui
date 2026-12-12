import assert from 'node:assert/strict'
import { test } from 'vitest'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { consumeDraftAttachments, pinDraftAttachments, pruneUnreferencedDraftAttachments } from '../../src/client/media/draft-attachments.ts'
import { expandAttachmentPlaceholders } from '../../src/client/media/attachment/placeholder.ts'
import { selectDraftImageOccurrences } from '../../src/client/media/image/placeholder.ts'
import { ImageAdmissionError, ImageTooLargeError } from '../../src/domain/media/errors.ts'

function addImage(store: DraftImageStore, width = 800, height = 600, bytes = 3) {
  return store.add({ bytes: new Uint8Array(bytes), mediaType: 'image/png', width, height })
}

test('preview and submission resolve canonical image occurrences in text order, including adjacent repeats', () => {
  const store = new DraftImageStore()
  const one = addImage(store)
  const two = addImage(store, 640, 480)
  assert.equal(one.placeholder, '[image #1 (800×600)]')
  assert.equal(two.placeholder, '[image #2 (640×480)]')

  const prefix = '分析 🔍 '
  const between = ' 与 '
  const suffix = ' 的差异  '
  const text = prefix + one.placeholder + between + two.placeholder + one.placeholder + suffix
  const first = prefix.length
  const second = first + one.placeholder.length + between.length
  const third = second + two.placeholder.length
  assert.deepEqual(selectDraftImageOccurrences(text, store), [
    { image: one, ordinal: 0, startOffset: first, endOffset: first + one.placeholder.length },
    { image: two, ordinal: 1, startOffset: second, endOffset: third },
    { image: one, ordinal: 2, startOffset: third, endOffset: third + one.placeholder.length },
  ])
  assert.deepEqual(expandAttachmentPlaceholders(text, store), [
    { type: 'text', text: prefix },
    { type: 'image', image: one },
    { type: 'text', text: between },
    { type: 'image', image: two },
    { type: 'image', image: one },
    { type: 'text', text: suffix },
  ])
})

test('edited, unknown and removed image tokens remain literal in both preview and submission', () => {
  const store = new DraftImageStore()
  const removed = addImage(store)
  const live = addImage(store)
  store.remove(removed.id)
  const literal = `${removed.placeholder} [image #2 (999×999)] [image #99 (800×600)]`
  const text = `${literal} ${live.placeholder}`
  assert.deepEqual(selectDraftImageOccurrences(text, store).map(item => item.image), [live])
  assert.deepEqual(expandAttachmentPlaceholders(text, store), [
    { type: 'text', text: literal + ' ' },
    { type: 'image', image: live },
  ])
  store.remove(live.id)
  assert.deepEqual(selectDraftImageOccurrences(text, store), [])
  assert.deepEqual(expandAttachmentPlaceholders(text, store), [{ type: 'text', text }])
})

test('staging counts recalled images as entries but only local bytes against the resident budget', () => {
  const store = new DraftImageStore(2, 100)
  const local = addImage(store, 1, 1, 40)
  const ref = { attachmentId: 'durable-image', mediaType: 'image/png' as const, bytes: 20 * 1024 * 1024, width: 800, height: 600 }
  const recalled = store.add({ mediaType: ref.mediaType, width: ref.width, height: ref.height, source: { type: 'recalled' }, recalledRef: ref })
  assert.deepEqual(recalled.recalledRef, ref)
  assert.equal(recalled.byteLength, ref.bytes)
  assert.equal(recalled.bytes.byteLength, 0)
  assert.equal(store.remainingBytes(), 60)
  assert.throws(() => addImage(store, 1, 1, 1), ImageAdmissionError)

  store.remove(recalled.id)
  assert.throws(() => addImage(store, 1, 1, 61), ImageTooLargeError)
  const second = addImage(store, 1, 1, 60)
  assert.equal(store.remainingBytes(), 0)
  assert.equal(store.get(local.id), local)
  store.remove(local.id)
  assert.equal(store.remainingBytes(), 40)
  addImage(store, 1, 1, 40)
  assert.equal(store.get(second.id), second)
})

test('pruning and consumption preserve a shared image until its last submission releases it', () => {
  const store = new DraftImageStore()
  const image = addImage(store)
  const unreferenced = addImage(store)
  pruneUnreferencedDraftAttachments(image.placeholder, store)
  assert.deepEqual(store.values(), [image])
  assert.equal(store.get(unreferenced.id), undefined)

  const first = pinDraftAttachments(image.placeholder, store)
  const second = pinDraftAttachments(image.placeholder, store)
  pruneUnreferencedDraftAttachments('', store)
  assert.equal(store.get(image.id), image)
  first()
  first()
  consumeDraftAttachments(image.placeholder, store)
  assert.equal(store.get(image.id), image, 'another accepted submission still owns the source')
  second()
  consumeDraftAttachments(image.placeholder, store)
  assert.deepEqual(store.values(), [])
})

test('session clearing preserves live and reserved drafts while full teardown drops both', () => {
  const store = new DraftImageStore()
  const live = addImage(store)
  const reserved = addImage(store)
  const stale = addImage(store)
  store.setLiveDraftTextSource(() => live.placeholder)
  const release = pinDraftAttachments(reserved.placeholder, store)
  store.clearUnpinned()
  assert.deepEqual(store.values(), [live, reserved])
  assert.equal(store.get(stale.id), undefined)
  store.clear()
  assert.deepEqual(store.values(), [])
  assert.equal(store.isPinned(reserved.id), false)
  release()
  assert.equal(store.isPinned(reserved.id), false)
})
