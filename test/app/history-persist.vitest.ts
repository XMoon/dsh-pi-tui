import assert from 'node:assert/strict'
import { test } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { existsSync, readFileSync } from 'node:fs'
import { persistAfterSession, persistHistoryRecord } from '../../src/app/submission/history-persist.ts'
import { historyFilePath, loadHistoryRecords } from '../../src/client/history/store.ts'

test('persistence waits for the resolved Session identity; rejected resolution writes nothing', async (t) => {
  const home = testLifecycle({ after: t.onTestFinished }).tempDir('pi-tui-history-persist-')
  const cwd = '/work/a'
  const file = historyFilePath(home, cwd)
  let resolve!: (id: string) => void
  const session = new Promise<string>(done => { resolve = done })
  const persist = (sessionId: string | undefined) => {
    assert.equal(persistHistoryRecord({ content: 'steer', cwd, sessionId, ts: 12, lastContent: undefined, file }), true)
  }
  const pending = persistAfterSession(() => session, persist)
  try {
    assert.equal(existsSync(file), false)
  } finally {
    resolve('ses_final')
    await pending
  }
  assert.deepEqual(loadHistoryRecords(file), [
    { content: 'steer', cwd, sessionId: 'ses_final', ts: 12, version: 2 },
  ])
  const before = readFileSync(file)
  await assert.rejects(persistAfterSession(async () => { throw new Error('creation failed') }, persist), /creation failed/)
  assert.deepEqual(readFileSync(file), before)
})

test('attachment-bearing drafts never reach plain-text history; successful rows preserve provenance', (t) => {
  const home = testLifecycle({ after: t.onTestFinished }).tempDir('pi-tui-history-persist-')
  const cwd = '/work/a'
  const file = historyFilePath(home, cwd)
  const base = { cwd, sessionId: 'ses_a', ts: 13, lastContent: undefined, file }
  assert.equal(persistHistoryRecord({ ...base, content: 'with attachment', hasAttachments: true }), false)
  assert.equal(existsSync(file), false)
  assert.equal(persistHistoryRecord({ ...base, content: 'prompt', writeId: 'w-1' }), true)
  assert.equal(persistHistoryRecord({ ...base, content: '/settings', sessionId: undefined }), true)
  assert.deepEqual(loadHistoryRecords(file), [
    { content: 'prompt', cwd, sessionId: 'ses_a', ts: 13, writeId: 'w-1', version: 2 },
    { content: '/settings', cwd, ts: 13, version: 2 },
  ])
})
