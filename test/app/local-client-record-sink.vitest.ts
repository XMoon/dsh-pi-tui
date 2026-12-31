/**
 * Surface-mode Client record sink: a non-secret owner-managed JSONL file.
 * Symlinked targets, 0755 parents and existing broader modes are accepted as
 * user layout; new files are 0600 and existing modes are never rewritten.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/local-client-record-sink
 */

import assert from 'node:assert/strict'
import { chmodSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { createSurfaceRecordSink } from '../../src/app/remote-process/local-client-entry.ts'

const ENV_NAME = 'SPLIT_PROCESS_CLIENT_RECORD_FILE'

function fixture(t: TestContext): { readonly root: string; readonly dir: string; readonly target: string } {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('client-record-sink-')
  const dir = join(root, 'logs')
  mkdirSync(dir, { mode: 0o755 })
  chmodSync(dir, 0o755)
  return { root, dir, target: join(dir, 'surface.jsonl') }
}

function withRecordFile<T>(value: string | undefined, run: () => T): T {
  const previous = process.env[ENV_NAME]
  if (value === undefined) delete process.env[ENV_NAME]
  else process.env[ENV_NAME] = value
  try {
    return run()
  } finally {
    if (previous === undefined) delete process.env[ENV_NAME]
    else process.env[ENV_NAME] = previous
  }
}

test('the surface record sink is optional and requires an absolute path', () => {
  assert.equal(withRecordFile(undefined, () => createSurfaceRecordSink()), undefined)
  assert.equal(withRecordFile('', () => createSurfaceRecordSink()), undefined)
  assert.throws(() => withRecordFile('relative/surface.jsonl', () => createSurfaceRecordSink()), /must be absolute/u)
})

test('a symlinked record target in a 0755 directory is followed and an existing 0644 mode is preserved', t => {
  const { dir, target } = fixture(t)
  const realTarget = join(dir, 'rotation-target.jsonl')
  writeFileSync(realTarget, '', { mode: 0o600 })
  chmodSync(realTarget, 0o644)
  symlinkSync(realTarget, target)
  const sink = withRecordFile(target, () => createSurfaceRecordSink())
  assert.ok(sink)
  sink.emit({ m4a0: 'client-started', processRole: 'client' })
  sink.emit({ m4a0: 'surface-status', connected: true })
  sink.close()
  assert.equal(lstatSync(target).isSymbolicLink(), true, 'the user symlink target is preserved')
  assert.equal(statSync(realTarget).mode & 0o777, 0o644, 'an existing file mode is never chmodded')
  assert.equal(statSync(dir).mode & 0o777, 0o755, 'the existing directory mode is never chmodded')
  const records = readFileSync(realTarget, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  assert.deepEqual(records, [
    { m4a0: 'client-started', processRole: 'client' },
    { m4a0: 'surface-status', connected: true },
  ])
})

test('a new record file is created 0600 while the 0755 parent is left untouched', t => {
  const { dir, target } = fixture(t)
  const sink = withRecordFile(target, () => createSurfaceRecordSink())
  assert.ok(sink)
  sink.emit({ m4a0: 'client-started' })
  sink.close()
  assert.equal(statSync(target).mode & 0o777, 0o600)
  assert.equal(statSync(dir).mode & 0o777, 0o755)
})

test('the Windows platform path applies no private ACL or reparse gate to the sanitized record sink', t => {
  const { dir, target } = fixture(t)
  const realTarget = join(dir, 'windows-target.jsonl')
  writeFileSync(realTarget, '', { mode: 0o600 })
  chmodSync(realTarget, 0o644)
  symlinkSync(realTarget, target)
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' })
    const sink = withRecordFile(target, () => createSurfaceRecordSink())
    assert.ok(sink)
    sink.emit({ m4a0: 'client-started' })
    sink.close()
  } finally {
    if (descriptor !== undefined) Object.defineProperty(process, 'platform', descriptor)
  }
  assert.match(readFileSync(realTarget, 'utf8'), /"m4a0":"client-started"/u)
  assert.equal(statSync(realTarget).mode & 0o777, 0o644)
})
