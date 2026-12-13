import assert from 'node:assert/strict'
import { test } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { appendHistoryRecord, historyFilePath, loadHistoryFile, loadHistoryRecords } from '../../src/client/history/store.ts'

test('reads the canonical per-cwd JSONL path and mixed legacy/current rows without inventing provenance', (t) => {
  const home = testLifecycle({ after: t.onTestFinished }).tempDir('pi-tui-history-')
  const file = join(home, 'user-history', 'fad3acf81dda8f0f13f3c9dcfff31bf8.jsonl')
  assert.equal(historyFilePath(home, '/work/alpha'), file)
  assert.notEqual(historyFilePath(home, '/work/beta'), file)
  assert.deepEqual(loadHistoryFile(file), [])
  assert.deepEqual(loadHistoryRecords(file), [])
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, [
    '{"content":"legacy"}',
    '',
    'torn json',
    '{"content":42}',
    '{"content":""}',
    String.raw`{"v":2,"content":"multi\nline","cwd":"/work/alpha","ts":42,"sessionId":"ses_a","writeId":"w-1","future":123}`,
    '{"v":2,"content":"bad metadata","cwd":42,"ts":"soon","sessionId":"","writeId":42}',
    '{"v":2,"content":"missing cwd","ts":43,"writeId":""}',
    '{"v":2,"content":"missing time","cwd":"/work/alpha"}',
    '{"v":3,"content":"future","cwd":"/other","ts":100}',
  ].join('\n'))
  const expected = [
    { content: 'legacy', cwd: null, ts: null, version: 1 },
    { content: 'multi\nline', cwd: '/work/alpha', ts: 42, sessionId: 'ses_a', writeId: 'w-1', version: 2 },
    { content: 'bad metadata', cwd: null, ts: null, version: 2 },
    { content: 'missing cwd', cwd: null, ts: 43, version: 2 },
    { content: 'missing time', cwd: '/work/alpha', ts: null, version: 2 },
    { content: 'future', cwd: null, ts: null, version: 1 },
  ]
  assert.deepEqual(loadHistoryRecords(file), expected)
  assert.deepEqual(loadHistoryFile(file), expected.map(row => row.content))
})

test('canonical append materializes the store, skips blank/adjacent repeats, and preserves multiline and nonadjacent repeats', (t) => {
  const home = testLifecycle({ after: t.onTestFinished }).tempDir('pi-tui-history-')
  const cwd = '/work/alpha'
  const file = historyFilePath(home, cwd)
  assert.equal(existsSync(file), false)
  const base = { v: 2 as const, cwd }
  assert.equal(appendHistoryRecord(file, { ...base, content: '   ', ts: 41 }, undefined), false)
  assert.equal(existsSync(file), false)
  assert.equal(appendHistoryRecord(file, { ...base, content: ' first ', ts: 42 }, undefined), true)
  assert.equal(appendHistoryRecord(file, { ...base, content: 'second\nline', ts: 43, sessionId: 'ses_1', writeId: 'w-1' }, 'first'), true)
  const before = readFileSync(file)
  assert.equal(appendHistoryRecord(file, { ...base, content: 'second\nline', ts: 44 }, 'second\nline'), false)
  assert.deepEqual(readFileSync(file), before)
  assert.equal(appendHistoryRecord(file, { ...base, content: 'first', ts: 45 }, 'second\nline'), true)
  assert.deepEqual(loadHistoryRecords(file), [
    { content: 'first', cwd, ts: 42, version: 2 },
    { content: 'second\nline', cwd, ts: 43, sessionId: 'ses_1', writeId: 'w-1', version: 2 },
    { content: 'first', cwd, ts: 45, version: 2 },
  ])
  assert.equal(readFileSync(file, 'utf8').trimEnd().split('\n').length, 3)
})

test('boot recall caps the latest 100 rows without modifying the canonical file', (t) => {
  const home = testLifecycle({ after: t.onTestFinished }).tempDir('pi-tui-history-')
  const file = historyFilePath(home, '/work/alpha')
  mkdirSync(dirname(file), { recursive: true })
  const rows = Array.from({ length: 120 }, (_, index) => ({ content: `entry ${index}` }))
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  const bytes = readFileSync(file)
  const stat = statSync(file)
  assert.deepEqual(loadHistoryFile(file), rows.slice(-100).map(row => row.content))
  assert.deepEqual(loadHistoryRecords(file).map(row => row.content), rows.map(row => row.content))
  assert.deepEqual(readFileSync(file), bytes)
  assert.equal(statSync(file).ino, stat.ino)
  assert.equal(statSync(file).mtimeMs, stat.mtimeMs)
})
