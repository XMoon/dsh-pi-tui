/**
 * Image-6A decoder tests: the REAL `sharp` adapter turns committed JPEG/WebP
 * fixtures into bounded PNG derivatives (EXIF orientation, first animation
 * frame, alpha, corruption and pixel ceilings).
 *
 * These tests intentionally use the production `convertKittyThumbnail` and the
 * actual native `sharp`/libvips install — no mock PNG may stand in for the
 * positive path. Fixture provenance and hashes live in
 * `test/fixtures/images/README.md`.
 * @module @xmoon76/dsh-pi-tui/kitty-thumbnail.test
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'
import sharp from 'sharp'
import {
  convertKittyThumbnail,
} from '../../src/client/media/image/kitty-thumbnail.ts'

const SAMPLE_JPEG = readFileSync(new URL('../fixtures/images/transcript-sample.jpg', import.meta.url))
const SAMPLE_WEBP = readFileSync(new URL('../fixtures/images/transcript-sample.webp', import.meta.url))
const ANIMATED_WEBP = readFileSync(new URL('../fixtures/images/transcript-animated.webp', import.meta.url))
const ALPHA_WEBP = readFileSync(new URL('../fixtures/images/transcript-alpha.webp', import.meta.url))
const ORIENTED_JPEG = readFileSync(new URL('../fixtures/images/transcript-oriented.jpg', import.meta.url))
const CORRUPT_JPEG = readFileSync(new URL('../fixtures/images/transcript-corrupt.jpg', import.meta.url))
const CORRUPT_WEBP = readFileSync(new URL('../fixtures/images/transcript-corrupt.webp', import.meta.url))
const OVER_LIMIT_JPEG = readFileSync(new URL('../fixtures/images/transcript-over-limit.jpg', import.meta.url))

/** Decode a derived PNG back into raw pixels for the colour/orientation checks. */
async function rawPixels(pngBase64: string): Promise<{ data: Buffer; width: number; height: number; channels: number }> {
  const { data, info } = await sharp(Buffer.from(pngBase64, 'base64')).raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height, channels: info.channels }
}

function pixel(data: Buffer, width: number, channels: number, x: number, y: number): number[] {
  const offset = (y * width + x) * channels
  return [...data.subarray(offset, offset + channels)]
}

test('a real JPEG becomes a bounded PNG with its real dimensions', async () => {
  const png = await convertKittyThumbnail(SAMPLE_JPEG, 'image/jpeg')
  const bytes = Buffer.from(png.base64, 'base64')
  assert.equal(png.byteLength, bytes.length, 'byteLength is the raw PNG size')
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature')
  const metadata = await sharp(bytes).metadata()
  assert.equal(metadata.format, 'png')
  assert.equal(png.width, 120)
  assert.equal(png.height, 80)
  assert.ok(png.byteLength > 0 && png.byteLength <= 4 * 1024 * 1024)
  assert.deepEqual([metadata.width, metadata.height], [120, 80])
})

test('a real static WebP becomes a PNG (no animation metadata)', async () => {
  const png = await convertKittyThumbnail(SAMPLE_WEBP, 'image/webp')
  const bytes = Buffer.from(png.base64, 'base64')
  const metadata = await sharp(bytes).metadata()
  assert.equal(metadata.format, 'png')
  assert.equal(metadata.pages, undefined, 'the derivative is a single-page PNG')
  assert.deepEqual([png.width, png.height], [120, 80])
})

test('a multi-frame WebP derives only its FIRST frame', async () => {
  const source = await sharp(ANIMATED_WEBP, { animated: true }).metadata()
  assert.equal(source.pages, 2, 'the fixture really has two frames')
  const png = await convertKittyThumbnail(ANIMATED_WEBP, 'image/webp')
  const pixels = await rawPixels(png.base64)
  // Frame 1 is solid red; frame 2 is solid blue. A derivative that carried the
  // second frame (or an animation loop) would not be red.
  const [red, green, blue] = pixel(pixels.data, pixels.width, pixels.channels, 32, 20)
  assert.ok(red! >= 250 && green! <= 5 && blue! <= 5, `first frame is red, got ${red},${green},${blue}`)
  const outputMetadata = await sharp(Buffer.from(png.base64, 'base64')).metadata()
  assert.equal(outputMetadata.pages, undefined, 'first page only, never an animation')
  assert.equal(outputMetadata.delay, undefined)
})

test('a transparent WebP keeps its alpha channel', async () => {
  const png = await convertKittyThumbnail(ALPHA_WEBP, 'image/webp')
  const pixels = await rawPixels(png.base64)
  assert.deepEqual([png.width, png.height], [48, 32], 'small sources are not enlarged')
  assert.equal(pixels.channels, 4, 'alpha survives the derivative')
  assert.equal(pixel(pixels.data, pixels.width, pixels.channels, 5, 10)[3], 0, 'left half is transparent')
  assert.equal(pixel(pixels.data, pixels.width, pixels.channels, 40, 10)[3], 255, 'right half is opaque')
})

test('EXIF orientation is applied to the pixels AND the derived dimensions', async () => {
  const png = await convertKittyThumbnail(ORIENTED_JPEG, 'image/jpeg')
  // Stored 60×30 with orientation 6: the DISPLAYED image is 30×60.
  assert.deepEqual([png.width, png.height], [30, 60], 'derived dimensions are the oriented ones')
  const pixels = await rawPixels(png.base64)
  const top = pixel(pixels.data, pixels.width, pixels.channels, 15, 5)
  const bottom = pixel(pixels.data, pixels.width, pixels.channels, 15, 55)
  // Left red / right blue rotated 90° clockwise becomes top red / bottom blue.
  assert.ok(top[0]! > 200 && top[2]! < 30, `rotated top is red, got ${top}`)
  assert.ok(bottom[2]! > 200 && bottom[0]! < 30, `rotated bottom is blue, got ${bottom}`)
})

test('a corrupt JPEG is rejected by the real decoder', async () => {
  await assert.rejects(
    convertKittyThumbnail(CORRUPT_JPEG, 'image/jpeg'),

  )
})

test('a corrupt WebP is rejected by the real decoder', async () => {
  await assert.rejects(
    convertKittyThumbnail(CORRUPT_WEBP, 'image/webp'),

  )
})

test('an input above the 25 MP decode ceiling is rejected before conversion', async () => {
  const source = await sharp(OVER_LIMIT_JPEG).metadata()
  assert.equal(source.width! * source.height!, 25_005_000, 'fixture exceeds 25_000_000 pixels')
  await assert.rejects(
    convertKittyThumbnail(OVER_LIMIT_JPEG, 'image/jpeg'),
    /pixel limit/i,
  )
})

test('large JPEG is fitted within 768 pixels without changing its aspect ratio', async () => {
  const source = await sharp({ create: { width: 1536, height: 1024, channels: 3, background: '#336699' } }).jpeg().toBuffer()
  const png = await convertKittyThumbnail(source, 'image/jpeg')
  const pixels = await rawPixels(png.base64)
  assert.deepEqual([png.width, png.height, pixels.width, pixels.height], [768, 512, 768, 512])
  assert.ok(png.byteLength > 0 && png.byteLength <= 4 * 1024 * 1024)
})
