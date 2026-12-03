import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { nameLinuxMainThread } from '../../src/runtime/process/thread-name.ts'

test('a read-only procfs leaves thread naming nonfatal and reports the OS error', { skip: process.platform !== 'linux' }, t => {
  const warnings: unknown[] = []
  const write = t.mock.method(fs, 'writeFileSync', () => {
    throw Object.assign(new Error('read-only file system'), { code: 'EROFS' })
  })
  try {
    assert.doesNotThrow(() => nameLinuxMainThread('xmdsh-host', {
      warn: (_message, fields) => { warnings.push(fields?.code) },
    }))
    assert.deepEqual(warnings, ['EROFS'])
  } finally {
    write.mock.restore()
  }
})
