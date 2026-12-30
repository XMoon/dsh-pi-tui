import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'vitest'

import {
  captureClientTransition,
  composerDraft,
  matchesKnownDraft,
  observeComposer,
  splitComposerRegion,
  waitForClientSessionTransition,
  type SplitProcessClient,
  type SplitProcessScene,
} from '../support/split-process-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const RULE = '─'.repeat(40)

function frame(prompt: string): string {
  return [RULE, `❯ ${prompt}`, RULE].join('\n')
}

test('returns real draft text raw, including presentation-hint and stderr lookalikes', () => {
  assert.deepEqual(observeComposer(frame('')), { kind: 'empty' })
  assert.deepEqual(observeComposer('❯ incomplete seat'), { kind: 'ambiguous' })
  assert.equal(composerDraft('❯ incomplete seat'), undefined)
  assert.deepEqual(observeComposer(frame('……')), { kind: 'draft', text: '……' })
  assert.deepEqual(observeComposer(frame('Plan mode · describe the task')), {
    kind: 'draft',
    text: 'Plan mode · describe the task',
  })
  assert.deepEqual(observeComposer(frame('[tui] 2026-12-06T00:00:00Z WARN Skills invalidation stream closed')), {
    kind: 'draft',
    text: '[tui] 2026-12-06T00:00:00Z WARN Skills invalidation stream closed',
  })
})

test('treats only a rule-line stderr notice as chrome over an empty seat', () => {
  const noticedRule = `${RULE} [connection] connection lost, retry #1`
  assert.deepEqual(observeComposer([noticedRule, '❯', RULE].join('\n')), { kind: 'empty' })
})

test('reads the whole painted draft, including two adjacent spaces', () => {
  const draft = '[file #1 (70.0 KiB)]  acp-output-tui-123'
  assert.equal(composerDraft(frame(draft)), draft)
})

test('matches a complete known draft across its display-only cursor marker', () => {
  assert.equal(matchesKnownDraft('A seed', 'A seed'), true)
  assert.equal(matchesKnownDraft('A seed…', 'A seed'), true)
  assert.equal(matchesKnownDraft('A see', 'A seed'), false)
  assert.equal(matchesKnownDraft(undefined, 'A seed'), false)
})

test('matches a bare command with its own command-menu filter, never with arguments', () => {
  assert.equal(matchesKnownDraft('login', '/login'), true)
  assert.equal(matchesKnownDraft('login…', '/login'), true)
  assert.equal(matchesKnownDraft('/login', '/login'), true)
  assert.equal(matchesKnownDraft('logi', '/login'), false)
  assert.equal(matchesKnownDraft('/login key', '/login key'), true)
  assert.equal(matchesKnownDraft('login key', '/login key'), false)
})

test('accepts the embedded working status in the editor top border', () => {
  const busyRule = `── 🐋 Working... ${'─'.repeat(30)}`
  assert.deepEqual(observeComposer([busyRule, '❯ draft', RULE].join('\n')), { kind: 'draft', text: 'draft' })
  assert.deepEqual(observeComposer([busyRule, '❯', RULE].join('\n')), { kind: 'empty' })
})

test('reads shell-mode composer regions between plain or busy borders', () => {
  const busyRule = `── 🐋 Working... ${'─'.repeat(30)}`
  assert.equal(splitComposerRegion([RULE, '!', RULE].join('\n'))?.composer, '!')
  assert.equal(splitComposerRegion([busyRule, '!!', RULE].join('\n'))?.composer, '!!')
  assert.equal(splitComposerRegion([busyRule, '! ls', RULE, 'footer'].join('\n'))?.below, 'footer')
})

function transitionFixture(
  life: ReturnType<typeof testLifecycle>,
  records: Array<{ m4b2s: string; openSessionId?: string }> = [],
) {
  const home = life.tempDir('split-transition-wait-')
  const logDir = join(home, 'logs', 'pi-tui-runtime', 'client')
  mkdirSync(logDir, { recursive: true, mode: 0o700 })
  const logFile = join(logDir, 'runtime-4242.log')
  writeFileSync(logFile, '', { mode: 0o600 })
  const scene = { installation: { dshHome: home } } as unknown as SplitProcessScene
  const client = {
    ready: { businessPid: 4242 },
    readRecords: () => records,
  } as unknown as SplitProcessClient
  return { scene, client, logFile }
}

test('session transition wait ignores unrelated catalog refreshes, prior reports and mismatched fresh reports', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = transitionFixture(life, [
    { m4b2s: 'surface-status', openSessionId: 'session-old' },
  ])
  // A prior identical A→B report must not satisfy a new transition that reuses
  // the same source and target ids.
  writeFileSync(fixture.logFile, 'INFO switch ok from=session-old to=session-target\n')
  const marker = captureClientTransition(fixture.scene, fixture.client)
  const waiting = waitForClientSessionTransition(
    fixture.scene, fixture.client, marker, 'session-target', 'resume transition', 5_000)
  // An old owner's in-flight catalog refresh lands after the marker but before
  // the target transition settles; fresh reports for a mismatched source or
  // target likewise must not release it.
  appendFileSync(fixture.logFile, 'INFO catalog applied epoch=8 source=invalidation\n')
  appendFileSync(fixture.logFile, 'INFO switch ok from=session-other to=session-target\n')
  appendFileSync(fixture.logFile, 'INFO switch ok from=session-old to=session-other\n')
  // Bounded observation window: unrelated catalog refreshes, an older
  // identical report and mismatched fresh reports do not prove this target
  // transition settled.
  const state = await Promise.race([
    waiting.then(() => 'settled'),
    sleep(120).then(() => 'pending'), // bounded negative observation window
  ])
  assert.equal(state, 'pending')
  appendFileSync(fixture.logFile, 'INFO switch ok from=session-old to=session-target\n')
  await waiting
})

test('first-owner /new settlement waits for the switch report targeting the created Session', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = transitionFixture(life)
  const marker = captureClientTransition(fixture.scene, fixture.client)
  const waiting = waitForClientSessionTransition(
    fixture.scene, fixture.client, marker, 'session-new', 'first /new', 5_000)
  // An unrelated catalog refresh lands while the first-owner transition is
  // still pending; only the exact from=(none) target report may release it.
  appendFileSync(fixture.logFile, 'INFO catalog applied epoch=8 source=invalidation\n')
  const state = await Promise.race([
    waiting.then(() => 'settled'),
    sleep(120).then(() => 'pending'), // bounded negative observation window
  ])
  assert.equal(state, 'pending')
  appendFileSync(fixture.logFile, 'INFO switch ok from=(none) to=session-new\n')
  await waiting
})
