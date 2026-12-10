/** Image thumbnail display, source identity, admission and resource lifecycle. */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, afterEach, vi } from 'vitest'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { resetCapabilitiesCache, setCapabilities, visibleWidth } from '@xmoon76/pi-tui'
import { ImageThumbnail } from '../../src/tui/components/media/image-thumbnail.ts'
import { ImageCache } from '../../src/client/media/image/cache.ts'
import { ImageLoader } from '../../src/client/media/image/loader.ts'
import {
  MAX_KITTY_THUMBNAIL_SOURCE_BYTES,
  convertKittyThumbnail,
  type KittyThumbnailConverter,
} from '../../src/client/media/image/kitty-thumbnail.ts'
import { type ImageAttachmentRefLike } from '../../src/domain/media/types.ts'
import { KittyGraphicsCore } from '../../src/tui/graphics/kitty-core.ts'
import { KittyTerminalFacade } from '../../src/tui/graphics/kitty-terminal.ts'
import { NativeKittyImage } from '../../src/tui/graphics/native-image.ts'
import { createDirectSixelGraphics } from '../../src/tui/graphics/sixel-image.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { createTmuxKittyGraphics } from '../../src/tui/graphics/tmux-image.ts'
import { createFakeTmuxCli } from '../support/fake-tmux-cli.ts'
import { KITTY_VIRTUAL_PLACEHOLDER } from '../../src/tui/graphics/tmux-virtual.ts'

const SAMPLE_JPEG = readFileSync(new URL('../fixtures/images/transcript-sample.jpg', import.meta.url))
const SAMPLE_WEBP = readFileSync(new URL('../fixtures/images/transcript-sample.webp', import.meta.url))
const SAMPLE_PNG = readFileSync(new URL('../fixtures/images/transcript-sample.png', import.meta.url))
const SAMPLE_GIF = readFileSync(new URL('../fixtures/images/transcript-sample.gif', import.meta.url))
const ORIENTED_JPEG = readFileSync(new URL('../fixtures/images/transcript-oriented.jpg', import.meta.url))
const CORRUPT_JPEG = readFileSync(new URL('../fixtures/images/transcript-corrupt.jpg', import.meta.url))

const REF: ImageAttachmentRefLike = {
  attachmentId: 'att-1',
  mediaType: 'image/png',
  bytes: SAMPLE_PNG.byteLength,
  width: 120,
  height: 80,
  name: 'shot.png',
}

const THEME = { fallbackColor: (text: string) => `[${text}]` }

afterEach(() => {
  vi.useRealTimers()
  resetCapabilitiesCache()
})


/** A loader whose underlying read resolves immediately to the given bytes. */
function loaderOf(bytes: Uint8Array): ImageLoader {
  return new ImageLoader(async () => ({ ref: {}, data: bytes }))
}

/** A loader whose read never settles (stays loading). */
function pendingLoader(): ImageLoader {
  return new ImageLoader(() => new Promise(() => {}))
}


test('a sub-42 grant still paints pixels with kitty support (PR-4B narrow fit)', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const loader = loaderOf(SAMPLE_PNG)
  loader.load(REF)
  const component = new ImageThumbnail(REF, loader, THEME, () => {})
  // The old 42-cell blanket ban is gone: the placement adapts through
  // maxWidthCells = min(MAX_IMAGE_WIDTH, width - 2) and the REAL painted
  // footprint decides the hit, so a 41-column grant paints its identity row
  // plus a real anchored Kitty APC body. The async read settles between the
  // two frames (the same drives-the-load-then-repaints contract as at 80).
  component.render(41)
  await until(() => loader.get(REF).state === 'ready', 'the raw PNG read')
  const lines = component.render(41)
  assert.ok(lines.length >= 2, `narrow render paints the info row plus a body:\n${lines.join('\n')}`)
  assert.ok(lines[0]!.includes('🖼️ '), `info row first: ${lines[0]}`)
  assert.ok(/^\x1b_G/.test(lines[1] ?? ''), 'the body starts with an anchored Kitty APC placement')
  const body = component.paintedImageBody(41)
  assert.ok(body !== undefined && body.rows > 0 && body.endCol > 0 && body.endCol <= 39,
    `the painted body is real and inside the width-2 margins: ${JSON.stringify(body)}`)
})

test('a 1..2 column grant keeps the info-only row and never paints pixels', () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const loader = loaderOf(SAMPLE_PNG)
  for (const width of [1, 2]) {
    const component = new ImageThumbnail(REF, loader, THEME, () => {})
    const lines = component.render(width)
    assert.equal(lines.length, 1, `width ${width}: one info row`)
    assert.ok(lines[0]!.includes('🖼️ '), `width ${width}: ${lines[0]}`)
    assert.equal(component.paintedImageBody(width), undefined, `width ${width}: no pixel body`)
    assert.equal(loader.get(REF).state, 'idle', 'no usable pixel width means no read')
  }
})


test('a still-loading ref renders the loading hint', () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const loader = pendingLoader()
  loader.load(REF)
  const component = new ImageThumbnail(REF, loader, THEME, () => {})
  const lines = component.render(80)
  assert.ok(lines[0]!.includes('…'), `loading hint: ${lines[0]}`)
})


test('unsupported terminals never trigger a load (round-2 finding 4)', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: null, trueColor: true, hyperlinks: false })
  let loads = 0
  const loader = new ImageLoader(async () => {
    loads += 1
    return { ref: {}, data: new Uint8Array([1]) }
  })
  const component = new ImageThumbnail(REF, loader, THEME, () => {})
  const lines = component.render(80)
  assert.ok(lines[0]!.includes('🖼️ shot.png') && lines[0]!.includes('120×80'), 'the attachment stays identifiable')
  assert.equal(visibleWidth('🖼️ '), 3, 'the emoji and gap occupy their terminal cells')
  assert.equal(lines.length, 1)
  assert.equal(component.paintedImageBody(80), undefined)
  await nextTurn()
  assert.equal(loads, 0, 'no pointless read for an unsupported terminal')
})


test('a capability flip (kitty → unsupported) drops the cached inline lines', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const loader = loaderOf(SAMPLE_PNG)
  loader.load(REF)
  await until(() => loader.get(REF).state === 'ready', 'the raw PNG read')
  const component = new ImageThumbnail(REF, loader, THEME, () => {})
  const inline = component.render(80)
  assert.ok(inline.join('\n').includes('\x1b_G'), 'inline first')
  resetCapabilitiesCache()
  setCapabilities({ images: null, trueColor: true, hyperlinks: false })
  const after = component.render(80)
  assert.ok(after.join('\n').includes('🖼'), 'capability flip falls back to text')
  assert.ok(!after.join('\n').includes('\x1b_G'))
  assert.equal(component.paintedImageBody(80), undefined)
  // And back again: the cache is keyed per capability.
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const again = component.render(80)
  assert.ok(again.join('\n').includes('\x1b_G'), 'kitty returns after the flip')
})

test('collapsed mode keeps the info bar and drops only the image rows', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const loader = loaderOf(SAMPLE_PNG)
  loader.load(REF)
  await until(() => loader.get(REF).state === "ready", "the raw PNG read")
  let collapsed = false
  const component = new ImageThumbnail(REF, loader, THEME, () => {}, () => collapsed)
  const expanded = component.render(80)
  assert.ok(expanded.join('\n').includes('\x1b_G'), 'expanded renders the image rows')
  assert.ok(expanded[0]!.includes('🖼️ shot.png · 120×80 · 258 B'), 'the info bar leads the expanded rows')
  // The toggle is read at render time: the cache key carries the bit, so a
  // flipped getter re-renders WITHOUT invalidate.
  collapsed = true
  const collapsedLines = component.render(80)
  assert.equal(collapsedLines.length, 1, 'collapsed renders exactly the info bar')
  assert.ok(collapsedLines[0]!.includes('🖼️ shot.png · 120×80 · 258 B'), 'the info bar survives the collapse')
  assert.ok(!collapsedLines.join('\n').includes('\x1b_G'), 'no image placement while collapsed')
  // And back: the same instance expands again.
  collapsed = false
  const again = component.render(80)
  assert.ok(again.join('\n').includes('\x1b_G'), 're-expand restores the image rows')
})

// ---------------------------------------------------------------------------
// Image-6A: Kitty JPEG/WebP preview body (derived PNG) and its pixel hit
// ---------------------------------------------------------------------------

const JPEG_REF: ImageAttachmentRefLike = {
  attachmentId: 'att-jpeg',
  mediaType: 'image/jpeg',
  bytes: SAMPLE_JPEG.byteLength,
  width: 120,
  height: 80,
  name: 'photo.jpg',
}

const WEBP_REF: ImageAttachmentRefLike = {
  attachmentId: 'att-webp',
  mediaType: 'image/webp',
  bytes: SAMPLE_WEBP.byteLength,
  width: 120,
  height: 80,
  name: 'graphic.webp',
}

/** Wait for a real event (a loader state), never for a wall-clock window. */
async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(`timed out waiting for ${label}`)
}

function imageLoaderWith(bytes: Uint8Array, convert?: KittyThumbnailConverter): ImageLoader {
  return new ImageLoader(async () => ({ ref: {}, data: bytes }), new ImageCache(), convert)
}

/**
 * TEST-ONLY ownership probe: the local `Image` the component currently
 * retains. It must be gone immediately after a non-pixel render (collapse /
 * narrow / unsupported / pending / error) or dispose — the point is that no
 * loader event or asynchronous completion is involved in that release.
 */
function retainedImage(component: ImageThumbnail): { readonly base64Data?: string } | undefined {
  return (component as unknown as { instance?: { base64Data?: string } }).instance
}

/** The first Kitty APC of a rendered body, decoded to its header + PNG. */
function kittyBody(lines: readonly string[]): { header: string; png: Buffer } | undefined {
  const match = /^\x1b_G([^;\x1b]*);([^\x1b]*)\x1b\\/.exec(lines[1] ?? '')
  if (match === null) return undefined
  return { header: match[1]!, png: Buffer.from(match[2]!, 'base64') }
}

/** PNG IHDR width/height (offset 16..24 after the 8-byte signature + IHDR chunk). */
function pngDimensions(png: Buffer): { width: number; height: number } {
  assert.deepEqual(
    [...png.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    'valid PNG',
  )
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

test('a JPEG on Kitty stays informational until the derived PNG is READY, then paints it', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  let conversions = 0
  const loader = imageLoaderWith(SAMPLE_JPEG, async (input, mediaType) => {
    conversions += 1
    return convertKittyThumbnail(input, mediaType)
  })
  loader.load(JPEG_REF)
  await until(() => loader.get(JPEG_REF).state === 'ready', 'the raw JPEG read')
  const component = new ImageThumbnail(JPEG_REF, loader, THEME, () => {})
  // Raw READY + preview idle: the info row gains the pending marker and NO
  // pixels; the conversion starts exactly once.
  const pending = component.render(80)
  assert.equal(pending.length, 1)
  assert.ok(pending[0]!.includes('🖼️ photo.jpg · 120×80'), `original info bar while pending: ${pending[0]}`)
  assert.ok(pending[0]!.includes('…'), 'pending marker')
  assert.ok(!pending.join('\n').includes('\x1b_G'), 'no pixel body before READY')
  assert.equal(component.paintedImageBody(80), undefined, 'no clickable body before READY')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(conversions, 1)
  await until(() => loader.getKittyThumbnail(JPEG_REF).state === 'ready', 'the derived PNG')
  const ready = component.render(80)
  const body = kittyBody(ready)
  assert.ok(body !== undefined, `a real Kitty APC body: ${JSON.stringify(ready.slice(0, 2))}`)
  assert.ok(body.header.includes('f=100'), 'PNG transmission (f=100)')
  const derived = pngDimensions(body.png)
  assert.deepEqual(derived, { width: 120, height: 80 }, 'the body payload is the derived PNG')
  assert.ok(ready[0]!.includes('🖼️ photo.jpg · 120×80'), 'the info bar keeps the ORIGINAL ref')
  const hit = component.paintedImageBody(80)
  assert.ok(hit !== undefined, 'ready pixels register a body hit')
  assert.equal(hit.endCol, Number(/c=(\d+)/.exec(body.header)![1]), 'the hit uses the painted c=')
  // A re-render is a cache hit: no second conversion, no second frame churn.
  component.render(80)
  component.render(80)
  assert.equal(conversions, 1, 'the render hot path never re-runs the decoder')
})

test('EXIF orientation: original info dimensions stay, the derived body uses the oriented ones', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const ref: ImageAttachmentRefLike = {
    attachmentId: 'att-oriented',
    mediaType: 'image/jpeg',
    bytes: ORIENTED_JPEG.byteLength,
    width: 60,
    height: 30,
    name: 'turned.jpg',
  }
  const loader = imageLoaderWith(ORIENTED_JPEG)
  loader.load(ref)
  await until(() => loader.get(ref).state === 'ready', 'the raw oriented JPEG')
  const component = new ImageThumbnail(ref, loader, THEME, () => {})
  component.render(80)
  await until(() => loader.getKittyThumbnail(ref).state === 'ready', 'the oriented derivative')
  const lines = component.render(80)
  const body = kittyBody(lines)
  assert.ok(body !== undefined)
  assert.deepEqual(pngDimensions(body.png), { width: 30, height: 60 }, 'the body is the EXIF-oriented PNG')
  assert.ok(lines[0]!.includes('🖼️ turned.jpg · 60×30'), 'the info bar keeps the stored original dimensions')
})

test('a WebP preview renders its derived PNG, and the info bar keeps image/webp identity', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const loader = imageLoaderWith(SAMPLE_WEBP)
  loader.load(WEBP_REF)
  await until(() => loader.get(WEBP_REF).state === 'ready', 'the raw WebP read')
  const component = new ImageThumbnail(WEBP_REF, loader, THEME, () => {})
  component.render(80)
  await until(() => loader.getKittyThumbnail(WEBP_REF).state === 'ready', 'the WebP derivative')
  const lines = component.render(80)
  const body = kittyBody(lines)
  assert.ok(body !== undefined)
  assert.deepEqual(pngDimensions(body.png), { width: 120, height: 80 })
  assert.ok(lines[0]!.includes('🖼️ graphic.webp · 120×80'), 'WebP info row keeps media identity by ref, not derived dims')
})

test('a failed conversion is a sanitized informational row with NO pixel body', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const loader = imageLoaderWith(CORRUPT_JPEG, async () => {
    throw new Error('native decoder exploded at /private/path/photo.jpg')
  })
  const ref = { ...JPEG_REF, attachmentId: 'att-fail', name: 'broken.jpg', bytes: CORRUPT_JPEG.byteLength }
  loader.load(ref)
  await until(() => loader.get(ref).state === 'ready', 'the raw bytes (the read itself is fine)')
  const component = new ImageThumbnail(ref, loader, THEME, () => {})
  component.render(80)
  await until(() => loader.getKittyThumbnail(ref).state === 'error', 'the preview failure')
  const lines = component.render(80)
  assert.equal(lines.length, 1)
  assert.ok(lines[0]!.includes('Preview unavailable'), 'the bounded reason is shown')
  assert.ok(!lines[0]!.includes('/private/path'), 'the raw native message/path is NOT printed')
  assert.ok(!lines.join('\n').includes('\x1b_G'), 'no pixels')
  assert.equal(component.paintedImageBody(80), undefined, 'no clickable body for a text row')
})

test('a busy preview names the bounded busy fallback and has no pixel body', () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const ready = { state: 'ready' as const, bytes: new Uint8Array([1]), base64: 'AQ==' }
  const fake = {
    get: () => ready,
    load: () => {},
    subscribe: () => () => {},
    getKittyThumbnail: () => ({ state: 'error' as const, reason: 'busy' as const }),
    loadKittyThumbnail: () => {},
  } as unknown as ImageLoader
  const component = new ImageThumbnail(JPEG_REF, fake, THEME, () => {})
  const lines = component.render(80)
  assert.equal(lines.length, 1)
  assert.ok(lines[0]!.includes('Preview unavailable (busy)'), `busy fallback: ${lines[0]}`)
  assert.equal(component.paintedImageBody(80), undefined)
})


test('an over-budget ref is refused BEFORE the attachment read', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  let reads = 0
  let conversions = 0
  const loader = new ImageLoader(
    async () => { reads += 1; return { ref: {}, data: SAMPLE_JPEG } },
    new ImageCache(),
    async (input, mediaType) => { conversions += 1; return convertKittyThumbnail(input, mediaType) },
  )
  const ref: ImageAttachmentRefLike = {
    attachmentId: 'att-too-large',
    mediaType: 'image/jpeg',
    bytes: MAX_KITTY_THUMBNAIL_SOURCE_BYTES + 1,
    width: 120,
    height: 80,
    name: 'huge.jpg',
  }
  const component = new ImageThumbnail(ref, loader, THEME, () => {})
  const lines = component.render(80)
  assert.equal(lines.length, 1)
  assert.ok(lines[0]!.includes('Preview unavailable'), `cheap preflight fallback: ${lines[0]}`)
  await nextTurn()
  assert.equal(reads, 0, 'the cheap preflight never reads the full attachment')
  assert.equal(conversions, 0)
  assert.equal(component.paintedImageBody(80), undefined)
})

test('PNG still uses the original raw payload and never calls the converter', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  let conversions = 0
  const ref: ImageAttachmentRefLike = {
    ...JPEG_REF,
    attachmentId: 'att-png',
    mediaType: 'image/png',
    bytes: SAMPLE_PNG.byteLength,
    name: 'native.png',
  }
  const loader = imageLoaderWith(SAMPLE_PNG, async (input, mediaType) => {
    conversions += 1
    return convertKittyThumbnail(input, mediaType)
  })
  loader.load(ref)
  await until(() => loader.get(ref).state === 'ready', 'the raw PNG read')
  const component = new ImageThumbnail(ref, loader, THEME, () => {})
  const lines = component.render(80)
  assert.deepEqual(kittyBody(lines)?.png, SAMPLE_PNG, 'PNG paints its exact original bytes')
  assert.equal(conversions, 0, 'PNG never enters the JPEG/WebP preview pipeline')
  assert.ok(component.paintedImageBody(80) !== undefined)
})

test('iTerm2 JPEG keeps the original OSC 1337 path and never converts', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'iterm2', trueColor: true, hyperlinks: false })
  let conversions = 0
  const loader = imageLoaderWith(SAMPLE_JPEG, async (input, mediaType) => {
    conversions += 1
    return convertKittyThumbnail(input, mediaType)
  })
  loader.load(JPEG_REF)
  await until(() => loader.get(JPEG_REF).state === 'ready', 'the raw JPEG read')
  const component = new ImageThumbnail(JPEG_REF, loader, THEME, () => {})
  const lines = component.render(80)
  assert.ok(lines.join('\n').includes('\x1b]1337;File='), 'iTerm2 carries the ORIGINAL MIME image')
  assert.ok(lines.join('\n').includes(SAMPLE_JPEG.toString('base64')), 'the OSC carries the original JPEG bytes')
  assert.equal(conversions, 0, 'iTerm2 never schedules a Kitty conversion')
  assert.ok(component.paintedImageBody(80) !== undefined, 'the OSC footprint is a real pixel body')
})


test('two occurrences of one JPEG share ONE conversion but paint independent Kitty IDs', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  let conversions = 0
  const loader = imageLoaderWith(SAMPLE_JPEG, async (input, mediaType) => {
    conversions += 1
    return convertKittyThumbnail(input, mediaType)
  })
  loader.load(JPEG_REF)
  await until(() => loader.get(JPEG_REF).state === 'ready', 'the raw JPEG')
  const first = new ImageThumbnail(JPEG_REF, loader, THEME, () => {})
  const second = new ImageThumbnail(JPEG_REF, loader, THEME, () => {})
  first.render(80)
  second.render(80)
  await until(() => loader.getKittyThumbnail(JPEG_REF).state === 'ready', 'the shared derivative')
  const firstBody = kittyBody(first.render(80))
  const secondBody = kittyBody(second.render(80))
  assert.ok(firstBody !== undefined && secondBody !== undefined)
  assert.equal(conversions, 1, 'the same (scope, id) derives once')
  const firstId = /i=(\d+)/.exec(firstBody.header)![1]
  const secondId = /i=(\d+)/.exec(secondBody.header)![1]
  assert.notEqual(firstId, secondId, 'each occurrence owns its own Kitty placement/id')
  assert.ok(first.paintedImageBody(80) !== undefined && second.paintedImageBody(80) !== undefined)
})


test('dispose during a pending conversion releases the subscription: no settle repaint', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  let releaseDerived: (() => void) | undefined
  const derived = await convertKittyThumbnail(SAMPLE_JPEG, 'image/jpeg')
  const loader = imageLoaderWith(SAMPLE_JPEG, () => new Promise(resolve => {
    releaseDerived = () => resolve(derived)
  }))
  loader.load(JPEG_REF)
  await until(() => loader.get(JPEG_REF).state === 'ready', 'the raw JPEG')
  let repaints = 0
  const component = new ImageThumbnail(JPEG_REF, loader, THEME, () => { repaints += 1 })
  component.render(80)
  await until(() => releaseDerived !== undefined, 'the preview converter release callback')
  component.dispose()
  assert.ok(releaseDerived !== undefined, 'the preview converter is pending before dispose')
  releaseDerived()
  await until(() => loader.getKittyThumbnail(JPEG_REF).state === 'ready', 'the derived PNG after dispose')
  assert.equal(repaints, 0, 'a disposed occurrence is never woken by a late conversion')
})

test('a failed RAW read on a JPEG keeps the read error and never starts a decoder', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  let conversions = 0
  const loader = new ImageLoader(
    async () => { throw new Error('storage down') },
    new ImageCache(),
    async (input, mediaType) => { conversions += 1; return convertKittyThumbnail(input, mediaType) },
  )
  const ref = { ...JPEG_REF, attachmentId: 'att-read-fail', name: 'unreachable.jpg' }
  loader.load(ref)
  await until(() => loader.get(ref).state === 'error', 'the raw read failure')
  const component = new ImageThumbnail(ref, loader, THEME, () => {})
  const lines = component.render(80)
  assert.ok(lines[0]!.includes('storage down'), `the RAW read error is reported, not a decode failure: ${lines[0]}`)
  assert.equal(conversions, 0, 'a read failure never reaches the decoder')
  assert.equal(loader.getKittyThumbnail(ref).state, 'idle', 'no preview state is fabricated for a failed read')
  assert.equal(component.paintedImageBody(80), undefined)
})

test('a capability flip rebuilds the body for the NEW protocol (derived PNG vs original MIME)', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const loader = imageLoaderWith(SAMPLE_JPEG)
  loader.load(JPEG_REF)
  await until(() => loader.get(JPEG_REF).state === 'ready', 'the raw JPEG')
  const component = new ImageThumbnail(JPEG_REF, loader, THEME, () => {})
  component.render(80)
  await until(() => loader.getKittyThumbnail(JPEG_REF).state === 'ready', 'the derived PNG')
  const kitty = component.render(80)
  assert.ok(kitty.join('\n').includes('\x1b_G'), 'Kitty paints the derived PNG')
  assert.ok(!kitty.join('\n').includes('\x1b]1337;File='), 'no iTerm2 sequence while Kitty')
  // Flip to iTerm2: the SAME component must render the ORIGINAL MIME image,
  // not the cached derived-PNG placement.
  resetCapabilitiesCache()
  setCapabilities({ images: 'iterm2', trueColor: true, hyperlinks: false })
  const iterm2 = component.render(80)
  assert.ok(iterm2.join('\n').includes('\x1b]1337;File='), 'iTerm2 paints the original image')
  assert.ok(!iterm2.join('\n').includes('\x1b_G'), 'the derived Kitty placement is gone')
  assert.ok(component.paintedImageBody(80) !== undefined, 'iTerm2 registers its real OSC footprint')
  // And back: Kitty must repaint the DERIVED PNG, not the fork JPEG fallback.
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const again = component.render(80)
  const body = kittyBody(again)
  assert.ok(body !== undefined, 'Kitty repaints a real APC')
  assert.ok(body.header.includes('f=100'), 'the repaint is the derived PNG payload')
  assert.deepEqual(pngDimensions(body.png), { width: 120, height: 80 })
  assert.ok(component.paintedImageBody(80) !== undefined)
})

test('a collapsed preview re-derives its payload after invalidation (no retained old bytes)', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const first = await convertKittyThumbnail(SAMPLE_JPEG, 'image/jpeg')
  const second = await convertKittyThumbnail(ORIENTED_JPEG, 'image/jpeg')
  let conversions = 0
  const loader = imageLoaderWith(SAMPLE_JPEG, async () => {
    conversions += 1
    return conversions === 1 ? first : second
  })
  const ref = { ...JPEG_REF, attachmentId: 'att-release', name: 'release.jpg' }
  loader.load(ref)
  await until(() => loader.get(ref).state === 'ready', 'the raw JPEG')
  let collapsed = false
  const component = new ImageThumbnail(ref, loader, THEME, () => {}, () => collapsed)
  component.render(80)
  await until(() => loader.getKittyThumbnail(ref).state === 'ready', 'the first derivative')
  const expanded = component.render(80)
  const firstBody = kittyBody(expanded)
  assert.ok(firstBody !== undefined)
  assert.deepEqual(pngDimensions(firstBody.png), { width: 120, height: 80 })
  assert.ok(retainedImage(component) !== undefined, 'the painted occurrence owns a local Image')
  // Collapsing returns an info-only frame: the local Image (and its base64
  // reference) is dropped IMMEDIATELY by that render — no loader event or
  // asynchronous completion participates in this assertion.
  collapsed = true
  const folded = component.render(80)
  assert.equal(folded.length, 1)
  assert.ok(!folded.join('\n').includes('\x1b_G'))
  assert.equal(retainedImage(component), undefined, 'collapse itself drops the local Image')
  assert.equal(component.paintedImageBody(80), undefined)
  // A trim/invalidation drops the raw and derived cache entries. If the
  // collapsed occurrence had retained its Image, re-expanding would paint the
  // OLD payload; the new derivative deliberately has different dimensions.
  loader.invalidate(ref.attachmentId)
  collapsed = false
  component.render(80)
  await until(() => loader.get(ref).state === 'ready', 'the fresh raw read')
  component.render(80)
  await until(() => loader.getKittyThumbnail(ref).state === 'ready', 'the second derivative')
  const again = component.render(80)
  const secondBody = kittyBody(again)
  assert.ok(secondBody !== undefined)
  assert.deepEqual(pngDimensions(secondBody.png), { width: 30, height: 60 },
    'the rebuilt body comes from the NEW derivative, not a retained payload')
  assert.equal(conversions, 2)
})

test('unknown/tmux and a 1..2-column grant never READ or CONVERT a real JPEG/WebP; 3 columns may', async () => {
  for (const images of [null, 2] as const) {
    resetCapabilitiesCache()
    setCapabilities({ images: images === 2 ? 'kitty' : images, trueColor: true, hyperlinks: false })
    let reads = 0
    let conversions = 0
    const loader = new ImageLoader(
      async () => { reads += 1; return { ref: {}, data: SAMPLE_JPEG } },
      new ImageCache(),
      async () => { conversions += 1; return { base64: '', width: 1, height: 1, byteLength: 0 } },
    )
    // PR-4B: the no-read guarantee belongs to the states that can never paint
    // pixels — no protocol, and a grant below the 2-cell margin budget. A 3+
    // column Kitty grant is a REAL pixel budget and may read/convert.
    const width = images === 2 ? 2 : 80
    for (const ref of [JPEG_REF, WEBP_REF]) {
      const component = new ImageThumbnail(ref, loader, THEME, () => {})
      const lines = component.render(width)
      assert.equal(lines.length, 1)
      assert.ok(lines[0]!.includes('🖼️ '), `info-only row for ${ref.mediaType} at ${String(images)}: ${lines[0]}`)
      assert.ok(!lines.join('\n').includes('\x1b_G'))
      assert.equal(component.paintedImageBody(width), undefined)
    }
    await nextTurn()
    assert.equal(reads, 0, `no attachment read for ${refsLabel(images)}`)
    assert.equal(conversions, 0, `no conversion for ${refsLabel(images)}`)
  }
  // The positive narrow case: a 3-column Kitty grant starts the read and the
  // derived preview (the old blanket ban is gone).
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  let reads = 0
  const loader = new ImageLoader(
    async () => { reads += 1; return { ref: {}, data: SAMPLE_JPEG } },
    new ImageCache(),
    async () => ({ base64: SAMPLE_PNG.toString('base64'), width: 1, height: 1, byteLength: SAMPLE_PNG.length }),
  )
  const component = new ImageThumbnail(JPEG_REF, loader, THEME, () => {})
  component.render(3)
  await until(() => loader.get(JPEG_REF).state === 'ready', 'the narrow raw read')
  assert.equal(reads, 1, 'a 3-column Kitty grant spends the read it can display')
})

function refsLabel(images: 'kitty' | null | 2): string {
  return images === 2 ? '2-column Kitty' : 'unknown/tmux'
}


test('dispose drops the local Image reference immediately', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const loader = imageLoaderWith(SAMPLE_JPEG)
  const ref = { ...JPEG_REF, attachmentId: 'att-dispose-payload', name: 'dispose.jpg' }
  loader.load(ref)
  await until(() => loader.get(ref).state === 'ready', 'the raw JPEG')
  const component = new ImageThumbnail(ref, loader, THEME, () => {})
  component.render(80)
  await until(() => loader.getKittyThumbnail(ref).state === 'ready', 'the derivative')
  component.render(80)
  assert.ok(retainedImage(component) !== undefined, 'the painted occurrence owns a local Image')
  component.dispose()
  assert.equal(retainedImage(component), undefined, 'dispose drops the local Image without any loader settle')
})

test('a source evicted while its preview is queued recovers on the next visible render', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const realDerived = await convertKittyThumbnail(SAMPLE_JPEG, 'image/jpeg')
  const held: Array<() => void> = []
  let conversions = 0
  const converter: KittyThumbnailConverter = () => {
    conversions += 1
    // A and B hold the two conversion slots; every later request resolves.
    if (conversions <= 2) {
      return new Promise(resolve => { held.push(() => resolve(realDerived)) })
    }
    return Promise.resolve(realDerived)
  }
  // The regression condition: the DEFAULT 32-entry raw cache.
  const loader = imageLoaderWith(SAMPLE_JPEG, converter)
  const a = { ...JPEG_REF, attachmentId: 'recover-a', name: 'a.jpg' }
  const b = { ...JPEG_REF, attachmentId: 'recover-b', name: 'b.jpg' }
  const c = { ...JPEG_REF, attachmentId: 'recover-c', name: 'recover.jpg' }
  for (const ref of [a, b, c]) loader.load(ref)
  await until(() => loader.get(a).state === 'ready' && loader.get(b).state === 'ready' && loader.get(c).state === 'ready', 'raw reads')
  loader.loadKittyThumbnail(a)
  loader.loadKittyThumbnail(b)
  await until(() => conversions === 2, 'two held conversions')
  loader.loadKittyThumbnail(c)
  assert.equal(loader.getKittyThumbnail(c).state, 'loading')
  // Evict C's raw bytes while it waits in the queue (32-entry default cache).
  const pressure = Array.from({ length: 32 }, (_value, index) => ({ ...JPEG_REF, attachmentId: `recover-p${index}`, name: `p${index}.jpg` }))
  for (const ref of pressure) loader.load(ref)
  await until(() => loader.get(c).state === 'idle', 'the raw source is evicted')
  held.shift()!()
  held.shift()!()
  await until(() => loader.getKittyThumbnail(c).state === 'idle', 'the dropped job releases its slot without a failure')
  // The next visible render goes through the ordinary raw-read path and then
  // re-requests the derivative; it must paint a REAL Kitty PNG, not remain
  // stuck on Preview unavailable.
  const component = new ImageThumbnail(c, loader, THEME, () => {})
  const first = component.render(80)
  assert.ok(first[0]!.includes('🖼️ recover.jpg · 120×80'), `the occurrence remains identifiable: ${first[0]}`)
  await until(() => loader.get(c).state === 'ready', 'the attachment is read again')
  const pending = component.render(80)
  assert.ok(pending[0]!.includes('…'), 'the fresh conversion is pending')
  await until(() => loader.getKittyThumbnail(c).state === 'ready', 'the re-derived preview')
  const lines = component.render(80)
  const body = kittyBody(lines)
  assert.ok(body !== undefined, 'the recovered attachment paints a Kitty body')
  assert.ok(body.header.includes('f=100'), 'the recovered body is a PNG transmission')
  assert.deepEqual(pngDimensions(body.png), { width: 120, height: 80 })
  assert.equal(conversions, 3, 'exactly one fresh conversion, no retry storm')
  component.render(80)
  component.render(80)
  assert.equal(conversions, 3, 'steady renders never re-convert')
})


/**
 * External review (PR #431): a raster the Kitty protocol cannot display keeps
 * the legacy text fallback and NEVER reaches the managed Core. The Core
 * transmits every payload as `f=100` (PNG), so handing it a GIF painted a
 * placement kitty could not decode — an empty image band where the fallback
 * used to be.
 */
test('a GIF keeps the text fallback and never reaches the managed core', async () => {
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const writes: string[] = []
  const terminal = {
    writes, columns: 80, rows: 24, kittyProtocolActive: false,
    start() {}, stop() {}, async drainInput() {}, write(data: string) { writes.push(data) },
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {},
    clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {}, setProgressState() {},
  }
  const core = new KittyGraphicsCore()
  const graphics = {
    mode: 'native' as const,
    canPaint: () => true,
    image: (source: never, options: never) => new NativeKittyImage(core, source, options),
    terminal: new KittyTerminalFacade(terminal, core),
    dispose: () => {},
  }
  const gif = SAMPLE_GIF
  const loader = new ImageLoader(async () => ({ ref: {}, data: gif }))
  const ref = { attachmentId: 'gif-1', mediaType: 'image/gif' as const, bytes: gif.length, width: 64, height: 40, name: 'a.gif' }
  loader.load(ref)
  const component = new ImageThumbnail(ref, loader, THEME, () => {}, undefined, undefined, undefined, graphics)
  component.render(80)
  await until(() => loader.get(ref).state === 'ready', 'the GIF read')
  const body = component.render(80).join('\n')

  assert.ok(!body.includes('\x1b_G'), 'no graphics command is emitted for a GIF')
  assert.ok(body.includes('🖼️ a.gif'), 'the identity row is still painted')
  assert.ok(body.includes('[Image: a.gif [image/gif] 64x40]'), 'and the legacy text fallback with it')
  assert.equal(component.paintedImageBody(80), undefined, 'a fallback row is never a clickable pixel body')
  assert.equal(core.residentImageCount, 0, 'the GIF never occupies the managed core')
})

/**
 * The fallback row obeys the SAME width contract as the legacy path
 * (`truncateToWidth(fallbackColor(...), width)`): a long attachment name must
 * never overrun the columns this component was granted, and never wrap into a
 * second row.
 */
test('a GIF fallback with a long name is clamped to the granted width', async () => {
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  const terminal = {
    writes: [] as string[], columns: 80, rows: 24, kittyProtocolActive: false,
    start() {}, stop() {}, async drainInput() {}, write(data: string) { this.writes.push(data) },
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {},
    clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {}, setProgressState() {},
  }
  const core = new KittyGraphicsCore()
  const graphics = {
    mode: 'native' as const,
    canPaint: () => true,
    image: (source: never, options: never) => new NativeKittyImage(core, source, options),
    terminal: new KittyTerminalFacade(terminal, core),
    dispose: () => {},
  }
  const gif = SAMPLE_GIF
  const loader = new ImageLoader(async () => ({ ref: {}, data: gif }))
  const ref = {
    attachmentId: 'gif-long',
    mediaType: 'image/gif' as const,
    bytes: gif.length,
    width: 64,
    height: 40,
    name: 'an-extremely-long-attachment-name-that-would-overflow-a-narrow-terminal.gif',
  }
  loader.load(ref)
  const component = new ImageThumbnail(ref, loader, THEME, () => {}, undefined, undefined, undefined, graphics)
  component.render(60)
  await until(() => loader.get(ref).state === 'ready', 'the GIF read')

  // PR-4B: every paintable width takes the two-row branch (identity row plus
  // fallback); the old narrow ban is gone, and 3 columns is the smallest
  // grant with a real pixel budget after the 2-cell margins.
  for (const width of [60, 44, 42, 3]) {
    const lines = component.render(width)
    assert.equal(lines.length, 2, `width ${width}: identity row plus fallback, never a wrapped extra row`)
    // The fallback row is the one this branch owns, and the legacy path clamped
    // it with `truncateToWidth`. (The identity row's own clamp is pre-existing
    // behaviour outside this branch — the screen truncates defensively.)
    const fallback = lines[1]!
    // At a 3-column grant the clamp necessarily reduces the fallback to its
    // ellipsis; from 42 columns up the whole `[Image: …` label fits.
    if (width >= 42) assert.ok(fallback.includes('[Image:'), `width ${width}: the fallback row is second`)
    assert.ok(
      visibleWidth(fallback) <= width,
      `width ${width}: the fallback stays inside the grant (got ${visibleWidth(fallback)})`,
    )
  }
})

/**
 * Image-7B-B: the consumer honors the EFFECTIVE protocol, not the fork's
 * process-wide capability. A tmux pane reports `images: null`, yet an admitted
 * virtual handle must paint — and its revocation must MISS the cache that held
 * the placeholder frame.
 */
test('an admitted tmux virtual handle paints where the fork reports no protocol, and revocation misses the cache', async (t) => {
  const cli = createFakeTmuxCli({ after: t.onTestFinished })
  const saved = new Map<string, string | undefined>()
  for (const key of [...Object.keys(cli.env), 'KITTY_WINDOW_ID', 'TERM_PROGRAM', 'ZELLIJ', 'STY', 'PI_IMAGE_PROTOCOL']) {
    saved.set(key, process.env[key])
    const value = cli.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.onTestFinished(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  resetCapabilitiesCache()
  setCapabilities({ images: null, trueColor: true, hyperlinks: false })
  const writes: string[] = []
  const terminal = {
    writes, columns: 80, rows: 24, kittyProtocolActive: false,
    start() {}, stop() {}, async drainInput() {}, write(data: string) { writes.push(data) },
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {},
    clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {}, setProgressState() {},
  }
  const graphics = createTmuxKittyGraphics(terminal, {}, { ...cli.env })
  assert.ok(graphics, 'the scripted server is the admitted topology')
  const loader = loaderOf(SAMPLE_PNG)
  const ref = { attachmentId: 'tmux-png', mediaType: 'image/png' as const, bytes: SAMPLE_PNG.length, width: 120, height: 80, name: 'tmux.png' }
  loader.load(ref)
  await until(() => loader.get(ref).state === 'ready', 'the PNG read')
  const component = new ImageThumbnail(ref, loader, THEME, () => {}, undefined, undefined, undefined, graphics)
  const painted = component.render(80).join('\n')
  assert.ok(painted.includes(KITTY_VIRTUAL_PLACEHOLDER), `the tmux card painted placeholders: ${JSON.stringify(painted.slice(0, 80))}`)
  assert.ok(!painted.includes('Preview unavailable'))
  const body = component.paintedImageBody(80)
  assert.ok(body !== undefined, 'the managed thumbnail owns a clickable body')

  // The live binding changes: the VERY SAME component must repaint text, and its
  // cache key must miss so no previously painted placeholder row survives.
  cli.setReply('show-options', { text: 'on\n' })
  // Only the contractual cache clock advances; the subprocess stays real.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.advanceTimersByTime(250)
  const revoked = component.render(80).join('\n')
  assert.equal(revoked.includes(KITTY_VIRTUAL_PLACEHOLDER), false, 'no placeholder cell survived the revocation')
  assert.equal(revoked.includes('\x1b_G'), false, 'and no Kitty command either')
  assert.equal(component.paintedImageBody(80), undefined, 'the revoked card owns no clickable body')
  assert.ok(revoked.includes('🖼️ tmux.png'), 'the identity row is still painted')
  graphics.dispose()
})

/**
 * Image-7B-B (plan §3 B3): the fold is decided BEFORE `loader.get`/`load`. A
 * collapsed occurrence that mounts with an IDLE loader must not start a durable
 * read at all — deciding the fold after the read spends a full attachment read
 * for pixels that can never be painted.
 */
test('a COLLAPSED occurrence with an idle loader starts no read at all', async () => {
  resetCapabilitiesCache()
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  let reads = 0
  const loader = new ImageLoader(async () => {
    reads += 1
    return { ref: {}, data: new Uint8Array([1, 2, 3]) }
  })
  const component = new ImageThumbnail(REF, loader, THEME, () => {}, () => true)
  const lines = component.render(80)
  assert.equal(reads, 0, 'a folded occurrence read no durable bytes')
  assert.equal(loader.get(REF).state, 'idle', 'the loader state was never advanced')
  assert.equal(lines.length, 1, 'only the constant info row was painted')
  assert.ok(lines[0]!.includes('🖼️ shot.png'), 'the identity row is still painted')
  assert.equal(component.paintedImageBody(80), undefined, 'a folded row is never a clickable body')

  // Expanding the SAME loader starts the read exactly once: the fold was the
  // only reason it had not started.
  const live = new ImageThumbnail(REF, loader, THEME, () => {}, () => false)
  live.render(80)
  await until(() => reads === 1, 'the expanded occurrence read')
  assert.equal(reads, 1, 'the expanded occurrence read the payload exactly once')
})

/**
 * RFL-001: the transcript occurrence is the one consumer whose frame cache is
 * decided by the component itself. A SIXEL raster settles asynchronously, so the
 * frame that follows the settle must be a NEW frame — without any input, resize
 * or invalidate — or the transcript image would stay its first fallback forever.
 *
 * This uses the REAL `DirectSixelGraphics` owner and the real async encoder, not
 * a fake body, so the assertion measures the production settle path.
 */
test('a derived JPEG SIXEL body becomes clickable only after the committed frame without invalidate', async (t) => {
  resetCapabilitiesCache()
  setCapabilities({ images: null, trueColor: true, hyperlinks: false })
  const home = testLifecycle({ after: t.onTestFinished }).tempDir('sixel-thumb-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.onTestFinished(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })

  const listeners = new Set<(supported: boolean) => void>()
  let cellListener: ((cell: { widthPx: number; heightPx: number }) => void) | undefined
  let repaints = 0
  const terminal = {
    writes: [] as string[], columns: 100, rows: 30, kittyProtocolActive: false,
    start() {}, stop() {}, async drainInput() {}, write(data: string) { this.writes.push(data) },
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {},
    clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {}, setProgressState() {},
    onSixelSupport(listener: (supported: boolean) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const screen = {
    queryCellSizeForSixel() {},
    onCellSizeObserved(listener: (cell: { widthPx: number; heightPx: number }) => void) {
      cellListener = listener
      return () => { cellListener = undefined }
    },
    async queryTerminalBackgroundColor() {
      return { r: 0x28, g: 0x2c, b: 0x34 }
    },
  }
  const graphics = createDirectSixelGraphics(terminal as never, { TERM: 'xterm-256color' }, () => { repaints += 1 })
  assert.ok(graphics !== undefined)
  t.onTestFinished(() => graphics.dispose())
  graphics.observeScreen(screen, terminal.columns, terminal.rows)
  for (const listener of [...listeners]) listener(true)
  cellListener?.({ widthPx: 10, heightPx: 20 })
  await until(() => graphics.canPaint(), 'the three verified facts')

  // Use the actual JPEG → PNG derivative and the actual SIXEL owner.
  const loader = imageLoaderWith(SAMPLE_JPEG)
  loader.load(JPEG_REF)
  await until(() => loader.get(JPEG_REF).state === 'ready', 'the attachment read')
  const component = new ImageThumbnail(JPEG_REF, loader, THEME, () => {}, undefined, undefined, undefined, graphics)
  component.render(80)
  await until(() => loader.getKittyThumbnail(JPEG_REF).state === 'ready', 'the derived PNG')
  // The Screen's frame: candidates are granted, materialized and committed. The
  // component alone only ever emits the inert marker.
  const frame = (width: number): string[] => {
    const lines = component.render(width)
    const port = graphics!.screen
    const token = lines.find(line => port.candidate(line) !== undefined)
    if (token === undefined) return lines
    const info = port.candidate(token)!
    port.reconcileVisible(screen, [{ line: token, cropTopRows: 0, visibleRows: info.layoutRows, physicalRow: 0 }])
    const out = [...lines]
    const dcs = port.materialize(token, 0, info.layoutRows)
    if (dcs === undefined) {
      port.framePainted(screen, [])
      return out
    }
    out[out.indexOf(token)] = dcs
    port.framePainted(screen, [{ line: token, dcs, cropTopRows: 0, visibleRows: port.footprint(dcs)?.rows ?? info.layoutRows, emitted: true }])
    return out
  }
  const first = frame(80)
  assert.ok(!first.join('').includes('\x1bP'), `the first frame is the text fallback: ${JSON.stringify(first)}`)
  assert.equal(component.paintedImageBody(80), undefined, 'a pending raster is not a clickable body')

  // NO invalidate(): the owner's own settle must be enough for the next frame.
  // `repaints` also counts the readiness commit, so the window starts HERE.
  const settledFrom = repaints
  await until(() => repaints > settledFrom, 'the owner settle')
  await new Promise(resolve => setImmediate(resolve))
  const second = frame(80)
  assert.ok(second.join('').includes('\x1bP'), `the settled raster reaches the next frame: ${JSON.stringify(second)}`)
  const body = component.paintedImageBody(80)
  assert.notEqual(body, undefined, 'and it registers the REAL footprint as the click body')
  const dcs = second.find(line => line.startsWith('\x1bP'))!
  const footprint = graphics.screen.footprint(dcs)!
  assert.deepEqual(body, { rows: footprint.rows, endCol: footprint.columns })
  assert.equal(component.paintedImageBody(40), undefined, 'another width is not the committed frame')
  assert.ok(second[0]!.includes('photo.jpg'), 'the derivative retains the original identity')
})
