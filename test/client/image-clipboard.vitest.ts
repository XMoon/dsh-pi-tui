/**
 * M3 tests: the clipboard platform decision tree and the per-platform
 * probes, driven by injected command mocks (plan §9 + the clipboard test
 * matrix: Wayland success, Wayland→X11 fallback, X11 success, WSL
 * PowerShell fallback, macOS, unsupported, empty clipboard, text-only).
 * @module @xmoon76/dsh-pi-tui/image-clipboard.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { commandOnPath, readClipboardImage, type ClipboardEnvironment, type RunCommand } from '../../src/client/clipboard/read.ts'
import { ClipboardImageError } from '../../src/domain/media/errors.ts'

/** A tiny valid PNG header (1×1). */
function pngBytes(): Buffer {
  const bytes = Buffer.alloc(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0, 0, 0, 13], 8)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  bytes.writeUInt32BE(1, 16)
  bytes.writeUInt32BE(1, 20)
  return bytes
}

/** A minimal JPEG with one SOF0 frame (1×1). */
function jpegBytes(): Buffer {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b,
    0x08, 0x00, 0x01,
    0x00, 0x01, 0x01,
    0x01, 0x11, 0x00,
  ])
}

/** A minimal lossy WebP header (VP8, 1×1). */
function webpBytes(): Buffer {
  const bytes = Buffer.alloc(30)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(22, 4)
  bytes.write('WEBP', 8, 'ascii')
  bytes.write('VP8 ', 12, 'ascii')
  bytes.writeUInt32LE(10, 16)
  bytes.writeUInt16LE(1, 26)
  bytes.writeUInt16LE(1, 28)
  return bytes
}

/** A minimal GIF89a logical screen descriptor (1×1). */
function gifBytes(): Buffer {
  const bytes = Buffer.alloc(13)
  bytes.write('GIF89a', 0, 'ascii')
  bytes.writeUInt16LE(1, 6)
  bytes.writeUInt16LE(1, 8)
  return bytes
}

const UNSUPPORTED_FORMAT_MESSAGE = 'Clipboard image format is unsupported. Supported: PNG, JPEG, WebP, GIF.'
const NO_IMAGE_DATA_MESSAGE = 'Clipboard advertised an image but no image data could be read.'

/** Assert one rejection is the fixed ClipboardImageError contract. */
async function rejectsWith(promise: Promise<unknown>, message: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) =>
    error instanceof ClipboardImageError && error.message === message)
}

function envOf(overrides: Partial<ClipboardEnvironment> = {}): ClipboardEnvironment {
  return {
    platform: 'linux',
    env: {},
    // The default assumes the platform helpers are installed; the
    // missing-helper tests pass `exists: () => false` explicitly.
    exists: () => true,
    ...overrides,
  }
}

function x11Record(png: Buffer | undefined): RunCommand {
  return (async (command: string, args: readonly string[]) => {
    if (args.includes('TARGETS')) {
      return { stdout: Buffer.from(png === undefined ? 'UTF8_STRING' : 'UTF8_STRING\nimage/png'), stderr: Buffer.alloc(0), code: 0 }
    }
    if (args.includes('image/png')) {
      return png === undefined ? { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 } : { stdout: png, stderr: Buffer.alloc(0), code: 0 }
    }
    return { stdout: Buffer.from('x11 paste text'), stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
}

test('Wayland: text-only clipboard returns the plain text payload', async () => {
  for (const text of ['中文', 'first\nsecond\n\n', '']) {
    const run: RunCommand = async (_command, args) => ({
      stdout: Buffer.from(args.includes('--list-types') ? 'text/plain' : args.includes('--no-newline') ? text : text + '\n'),
      stderr: Buffer.alloc(0), code: 0,
    })
    assert.deepEqual(await readClipboardImage(run, envOf({ env: { WAYLAND_DISPLAY: 'wayland-0' } })), { kind: 'text', text })
  }
})

test('an advertised image/png returns bytes; text-only returns text', async () => {
  const image = await readClipboardImage(x11Record(pngBytes()), envOf({ env: { DISPLAY: ':0' } }))
  assert.equal(image.kind, 'image')
  if (image.kind === 'image') assert.equal(image.mediaType, 'image/png')
  const text = await readClipboardImage(x11Record(undefined), envOf({ env: { DISPLAY: ':0' } }))
  assert.deepEqual(text, { kind: 'text', text: 'x11 paste text' })
})

test('no display and no wayland resolves to unsupported without probing', async () => {
  let ran = false
  const run = (async () => { ran = true; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 1 } }) as unknown as RunCommand
  const result = await readClipboardImage(run, envOf({}))
  assert.deepEqual(result, { kind: 'unsupported' })
  assert.equal(ran, false)
})

test('Termux resolves to unsupported without probing', async () => {
  let ran = false
  const run = (async () => { ran = true; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 1 } }) as unknown as RunCommand
  const result = await readClipboardImage(run, envOf({ env: { TERMUX_VERSION: '0.118.0' } }))
  assert.deepEqual(result, { kind: 'unsupported' })
  assert.equal(ran, false)
})

test('WSL converts the temp path with wslpath before PowerShell (review finding 5)', async () => {
  const calls: string[] = []
  const run = (async (command: string, args: readonly string[]) => {
    calls.push(command)
    if (command === 'wslpath') {
      assert.ok(args.includes('-w'), 'wslpath receives -w')
      assert.ok(args.some(arg => arg.startsWith('/')), 'the LINUX temp path is converted')
      return { stdout: Buffer.from('\\\\wsl$\\Ubuntu\\tmp\\dsh-clipboard-x.png'), stderr: Buffer.alloc(0), code: 0 }
    }
    assert.equal(command, 'powershell.exe')
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
  const result = await readClipboardImage(run, envOf({ env: { WSL_DISTRO_NAME: 'Ubuntu', WAYLAND_DISPLAY: 'wayland-0' } }))
  assert.deepEqual(calls.slice(0, 2), ['wslpath', 'powershell.exe'], 'wslpath runs FIRST')
  assert.equal(result.kind, 'text', 'no PNG written by the bridge → text fallback')
})

test('macOS: an ok probe without a readable temp PNG rejects instead of pasting empty text', async () => {
  // The reviewer's probe: the script reports a written PNG but the temp file
  // is missing, so the confirmed image read failure must reject — never fall
  // back to an (empty) text payload.
  let calls = 0
  const run = (async () => {
    calls += 1
    return { stdout: Buffer.from('ok'), stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
  await rejectsWith(
    readClipboardImage(run, envOf({ platform: 'darwin' })),
    'Failed to read the clipboard image from the temporary file.',
  )
  assert.equal(calls, 1, 'a confirmed image never degrades to the text fallback')
})

test('missing wl-paste/xclip resolves to unsupported instead of a raw exec error (review finding 7)', async () => {
  let ran = false
  const run = (async () => { ran = true; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 } }) as unknown as RunCommand
  const wayland = await readClipboardImage(run, envOf({ env: { WAYLAND_DISPLAY: 'wayland-0' }, exists: () => false }))
  assert.deepEqual(wayland, { kind: 'unsupported' })
  const x11 = await readClipboardImage(run, envOf({ env: { DISPLAY: ':0' }, exists: () => false }))
  assert.deepEqual(x11, { kind: 'unsupported' })
  assert.equal(ran, false, 'no command ran without the helper present')
})

test('helper lookup uses PATH entries and preserves Windows colons', (t) => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('clipboard-path-')
  const missing = join(root, 'missing')
  const present = join(root, 'present')
  mkdirSync(present)
  const command = 'clipboard-helper'
  writeFileSync(join(present, command), '')
  assert.equal(commandOnPath(command, missing, process.platform), false)
  if (process.platform !== 'win32') {
    assert.equal(commandOnPath(command, `${missing}:${present}`, 'linux'), true)
  }
  // A real drive path on Windows; a legal colon-containing directory on
  // POSIX exercises the same semicolon parsing without relying on host PATH.
  const windowsEntry = process.platform === 'win32' ? present : join(root, 'drive:entry')
  if (windowsEntry !== present) {
    mkdirSync(windowsEntry)
    writeFileSync(join(windowsEntry, command), '')
  }
  assert.equal(commandOnPath(command, `${missing};${windowsEntry}`, 'win32'), true)
  assert.equal(commandOnPath(command, `${missing};${join(root, 'also-missing')}`, 'win32'), false)
})

test('Wayland without wl-paste falls through to X11 xclip (review finding 4)', async () => {
  const calls: string[] = []
  const run = (async (command: string, args: readonly string[]) => {
    calls.push(command)
    if (args.includes('TARGETS')) return { stdout: Buffer.from('UTF8_STRING'), stderr: Buffer.alloc(0), code: 0 }
    return { stdout: Buffer.from('x11 text'), stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
  const env = envOf({
    env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
    exists: (command) => command === 'xclip',
  })
  const result = await readClipboardImage(run, env)
  assert.deepEqual(result, { kind: 'text', text: 'x11 text' })
  assert.ok(calls.length >= 1 && calls.every(command => command === 'xclip'), 'only xclip ran after wl-paste was missing')
})

test('PowerShell text fallback preserves Unicode and intentional trailing line breaks', async () => {
  for (const env of [envOf({ platform: 'win32' }), envOf({ env: { WSL_DISTRO_NAME: 'Debian' } })]) {
    for (const text of ['中文', 'first\r\n第二行\r\n\r\n', '']) {
      const calls: string[] = []
      const run: RunCommand = async (command, args) => {
        calls.push(command)
        if (command === 'wslpath') return { stdout: Buffer.from('C:\\temp\\clipboard.png'), stderr: Buffer.alloc(0), code: 0 }
        assert.equal(command, 'powershell.exe')
        const script = args.at(-1)!
        const output = script.includes('GetImage') ? '' : script.includes('OpenStandardOutput()') && /Get-Clipboard\s+-Raw\b/.test(script) ? text : text + '\r\n'
        return { stdout: Buffer.from(output), stderr: Buffer.alloc(0), code: 0 }
      }
      assert.deepEqual(await readClipboardImage(run, env), { kind: 'text', text })
      assert.deepEqual(calls, env.platform === 'win32'
        ? ['powershell.exe', 'powershell.exe']
        : ['wslpath', 'powershell.exe', 'powershell.exe'])
    }
  }
})

// ── advertised images that cannot be decoded are errors, never empty text ──

const WAYLAND_ENV = envOf({ env: { WAYLAND_DISPLAY: 'wayland-0' } })
const X11_ENV = envOf({ env: { DISPLAY: ':0' } })

test('X11: a non-zero image probe exit rejects even when stdout is non-empty', async () => {
  const run = (async (command: string, args: readonly string[]) => {
    if (args.includes('TARGETS')) {
      return { stdout: Buffer.from('UTF8_STRING\nimage/png'), stderr: Buffer.alloc(0), code: 0 }
    }
    return { stdout: pngBytes(), stderr: Buffer.alloc(0), code: 4 }
  }) as unknown as RunCommand
  await rejectsWith(readClipboardImage(run, X11_ENV), 'clipboard command failed: xclip (exit 4)')
})

test('a clipboard advertising only an unsupported image format rejects without reading default text', async () => {
  const waylandCalls: string[][] = []
  const wayland = (async (_command: string, args: readonly string[]) => {
    waylandCalls.push([...args])
    if (args.includes('--list-types')) {
      return { stdout: Buffer.from('text/plain\nimage/tiff'), stderr: Buffer.alloc(0), code: 0 }
    }
    return { stdout: Buffer.from('plain text'), stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
  await rejectsWith(readClipboardImage(wayland, WAYLAND_ENV), UNSUPPORTED_FORMAT_MESSAGE)
  assert.deepEqual(waylandCalls.map(args => [...args]), [['--list-types']],
    'no default-text read may run once an image was advertised')

  const x11Calls: string[][] = []
  const x11 = (async (_command: string, args: readonly string[]) => {
    x11Calls.push([...args])
    if (args.includes('TARGETS')) {
      return { stdout: Buffer.from('UTF8_STRING\nimage/tiff'), stderr: Buffer.alloc(0), code: 0 }
    }
    return { stdout: Buffer.from('plain text'), stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
  await rejectsWith(readClipboardImage(x11, X11_ENV), UNSUPPORTED_FORMAT_MESSAGE)
  assert.equal(x11Calls.length, 1, 'only the TARGETS lookup ran for an unsupported image format')
})

test('an advertised supported image with only empty payloads rejects as no image data', async () => {
  const wayland = (async (_command: string, args: readonly string[]) => {
    if (args.includes('--list-types')) {
      return { stdout: Buffer.from('image/png'), stderr: Buffer.alloc(0), code: 0 }
    }
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
  await rejectsWith(readClipboardImage(wayland, WAYLAND_ENV), NO_IMAGE_DATA_MESSAGE)

  const x11 = (async (_command: string, args: readonly string[]) => {
    if (args.includes('TARGETS')) {
      return { stdout: Buffer.from('image/png'), stderr: Buffer.alloc(0), code: 0 }
    }
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
  await rejectsWith(readClipboardImage(x11, X11_ENV), NO_IMAGE_DATA_MESSAGE)

  // A genuinely image-less clipboard keeps its text semantics, empty included.
  const textOnlyEmpty = (async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 })) as unknown as RunCommand
  assert.deepEqual(await readClipboardImage(textOnlyEmpty, WAYLAND_ENV), { kind: 'text', text: '' })
})

test('an image payload is classified by its MAGIC bytes, not by the advertised MIME string', async () => {
  const payloads: ReadonlyArray<readonly [string, Buffer]> = [
    ['image/png', pngBytes()],
    ['image/jpeg', jpegBytes()],
    ['image/webp', webpBytes()],
    ['image/gif', gifBytes()],
  ]
  for (const [advertised, payload] of payloads) {
    const run = (async (_command: string, args: readonly string[]) => {
      if (args.includes('--list-types')) {
        return { stdout: Buffer.from(`text/plain\n${advertised}`), stderr: Buffer.alloc(0), code: 0 }
      }
      return { stdout: payload, stderr: Buffer.alloc(0), code: 0 }
    }) as unknown as RunCommand
    const result = await readClipboardImage(run, WAYLAND_ENV)
    assert.equal(result.kind, 'image', `${advertised} payload must parse`)
    if (result.kind === 'image') {
      assert.equal(result.mediaType, advertised, 'the parsed MIME matches the payload')
      assert.deepEqual([result.width, result.height], [1, 1])
      assert.deepEqual(result.bytes, payload, 'the clipboard retains the original encoded bytes')
    }
  }
  // The advertised label is a hint only: a PNG label carrying JPEG bytes is
  // classified by the parser (the MIME magic stays the authority).
  const mismatched = (async (_command: string, args: readonly string[]) => {
    if (args.includes('--list-types')) {
      return { stdout: Buffer.from('image/png'), stderr: Buffer.alloc(0), code: 0 }
    }
    return { stdout: jpegBytes(), stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
  const result = await readClipboardImage(mismatched, WAYLAND_ENV)
  assert.equal(result.kind, 'image')
  if (result.kind === 'image') assert.equal(result.mediaType, 'image/jpeg', 'magic bytes win over the advertised label')
})

test('macOS: a PNG pasteboard still reads directly; a TIFF-only pasteboard rejects as unsupported', async () => {
  const pngRun = (async (_command: string, args: readonly string[]) => {
    const script = args[1] ?? ''
    const match = /POSIX file "([^"]+)"/u.exec(script)
    if (match === null) return { stdout: Buffer.from('clipboard text'), stderr: Buffer.alloc(0), code: 0 }
    writeFileSync(match[1]!, pngBytes())
    return { stdout: Buffer.from('ok'), stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
  const image = await readClipboardImage(pngRun, envOf({ platform: 'darwin' }))
  assert.equal(image.kind, 'image', 'the AppKit PNG payload parses')

  const sentinelCalls: string[] = []
  const tiffRun = (async (_command: string, args: readonly string[]) => {
    sentinelCalls.push(args[1] ?? '')
    return { stdout: Buffer.from('unsupported-image'), stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
  await rejectsWith(readClipboardImage(tiffRun, envOf({ platform: 'darwin' })), UNSUPPORTED_FORMAT_MESSAGE)
  assert.equal(sentinelCalls.length, 1, 'a TIFF sentinel never triggers the plain-text fallback')
})

test('macOS: text-only fallback preserves Unicode and intentional trailing line breaks', async () => {
  for (const text of ['中文', 'first\n第二行\r\n\n', '']) {
    const calls: string[] = []
    const run: RunCommand = async (command, args) => {
      calls.push(command)
      assert.equal(command, 'osascript')
      const script = args.at(-1)!
      const output = script.includes('dataForType:') ? '' : script.includes('fileHandleWithStandardOutput()') ? text : text + '\n'
      return { stdout: Buffer.from(output), stderr: Buffer.alloc(0), code: 0 }
    }
    assert.deepEqual(await readClipboardImage(run, envOf({ platform: 'darwin' })), { kind: 'text', text })
    assert.deepEqual(calls, ['osascript', 'osascript'])
  }
})

test('failed macOS and Windows text helpers reject rather than returning partial text', async () => {
  for (const [platform, message] of [
    ['win32', 'powershell failed (exit 5)'],
    ['darwin', 'clipboard command failed: osascript (exit 5)'],
  ] as const) {
    const run: RunCommand = async (_command, args) => {
      const script = args.at(-1)!
      if (script.includes('GetImage') || script.includes('dataForType:')) {
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }
      }
      return { stdout: Buffer.from('partial'), stderr: Buffer.from('read failed'), code: 5 }
    }
    await rejectsWith(readClipboardImage(run, envOf({ platform })), message)
  }
})

test('Windows: the GetImage script verifies the saved temp PNG exists (no silent no-file save)', async () => {
  const run = (async (_command: string, args: readonly string[]) => {
    const script = args[2] ?? ''
    assert.ok(script.includes('Test-Path -LiteralPath'),
      `the Save must be followed by an existence check: ${script}`)
    // The guard exits non-zero when the saved file is missing: the failure is
    // reported, never interpreted as "no image".
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 3 }
  }) as unknown as RunCommand
  await rejectsWith(readClipboardImage(run, envOf({ platform: 'win32' })), 'powershell failed (exit 3)')
})
