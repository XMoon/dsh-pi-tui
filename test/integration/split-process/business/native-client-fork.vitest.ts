/**
 * Installed-package Split-process proof for Native Client `forkSession`.
 *
 * REAL: the packed `@xmoon76/dsh-pi-tui/native-client` entry, a real Host/Client
 * over local/3, the official generated `session.fork`, Host persistence and
 * the real long-turn workload. ABSENT: a physical terminal.
 */
import assert from 'node:assert/strict'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
  type SessionEvent,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  createInstalledAttacher,
  preserveNativeEnvironment,
} from '../../../support/native-remote-fixture.ts'
import type {
  NativeClient,
  NativeForkResult,
  NativePromptResult,
  NativeRemoteClient,
} from '../../../../src/app/remote-process/native-client.ts'

function acceptedRequestId(result: NativePromptResult): string {
  expect(result.kind, JSON.stringify(result)).toBe('accepted')
  if (result.kind !== 'accepted') throw new Error('unreachable')
  return result.requestId
}

function committedSessionId(result: NativeForkResult): string {
  expect(result.kind, JSON.stringify(result)).toBe('committed')
  if (result.kind !== 'committed') throw new Error('unreachable')
  expect(result.value.sessionId).not.toBe('')
  return result.value.sessionId
}

async function waitForEvents(
  scene: SplitProcessScene,
  sessionId: string,
  predicate: (events: readonly SessionEvent[]) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<readonly SessionEvent[]> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const events = scene.sessionEvents(sessionId)
    if (events !== undefined && predicate(events)) return events
    if (Date.now() >= deadline) throw new Error(`${label}: timed out after ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

function eventSeqs(events: readonly SessionEvent[]): readonly number[] {
  return events.map(event => event.seq ?? -1)
}

function bodyEvents(events: readonly SessionEvent[]): readonly SessionEvent[] {
  return events.filter(event => event.type !== 'session')
}

test.each(['local', 'remote'] as const)('qualifies installed Native Client forkSession over the real Host wire (%s)', { timeout: 600_000 }, async (mode) => {
  const scene = await createSplitProcessScene()
  const restoreEnv = preserveNativeEnvironment()
  const attacher = await createInstalledAttacher(scene, mode, { label: 'fork' })
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'long-turn' })
    let client: NativeClient | NativeRemoteClient | undefined
    try {
      await attacher.login(host)
      client = await attacher.attach(host)
      const workspacePath = join(scene.workDir, 'native-fork-workspace')
      mkdirSync(workspacePath, { recursive: true, mode: 0o700 })
      const workspace = await client.createWorkspace(workspacePath)
      expect(workspace.kind, JSON.stringify(workspace)).toBe('committed')
      if (workspace.kind !== 'committed') throw new Error('unreachable')
      const created = await client.createSession({
        workspaceId: workspace.value.workspace.workspaceId,
        agentPreset: 'standard',
      })
      expect(created.kind, JSON.stringify(created)).toBe('committed')
      if (created.kind !== 'committed') throw new Error('unreachable')
      const sourceId = created.value.sessionId
      const opened = await client.openSession(sourceId)
      expect(opened.kind).toBe('ok')
      if (opened.kind !== 'ok') throw new Error('unreachable')
      const session = opened.value
      const releasePath = host.holdReleasePath
      assert.ok(releasePath !== undefined && releasePath !== null, 'the long-turn release barrier exists')

      writeFileSync(releasePath, 'release\n', { mode: 0o600, flag: 'wx' })
      const firstPrompt = await session.prompt({ content: [{ type: 'text', text: 'native fork first turn' }] })
      acceptedRequestId(firstPrompt)
      const firstEvents = await waitForEvents(
        scene,
        sourceId,
        events => events.some(event => event.type === 'user/message'
          && event.data?.source?.rpcId === (firstPrompt.kind === 'accepted' ? firstPrompt.requestId : ''))
          && events.some(event => event.type === 'turn/end'),
        'first completed turn',
      )
      const firstTurnEnd = firstEvents.findLast(event => event.type === 'turn/end')
      assert.ok(firstTurnEnd !== undefined, 'the first turn has a durable turn/end')
      const firstTurnEndSeq = firstTurnEnd.seq ?? -1
      expect(firstTurnEndSeq).toBeGreaterThanOrEqual(0)

      unlinkSync(releasePath)
      const secondPrompt = await session.prompt({ content: [{ type: 'text', text: 'native fork second turn' }] })
      acceptedRequestId(secondPrompt)
      writeFileSync(releasePath, 'release\n', { mode: 0o600, flag: 'wx' })
      const sourceEvents = await waitForEvents(
        scene,
        sourceId,
        events => events.some(event => event.type === 'turn/end' && (event.seq ?? -1) > firstTurnEndSeq),
        'second completed turn',
      )
      expect(sourceEvents.filter(event => event.type === 'turn/end')).toHaveLength(2)
      const sourceBody = bodyEvents(sourceEvents)
      const sourceInfoBefore = await client.readSessionInfo(sourceId)
      expect(sourceInfoBefore.kind).toBe('ok')
      if (sourceInfoBefore.kind !== 'ok') throw new Error('unreachable')

      // Default cut: the official latest completed-turn prefix.
      const defaultFork = await client.forkSession(sourceId)
      const defaultChildId = committedSessionId(defaultFork)
      expect(defaultChildId).not.toBe(sourceId)
      const defaultEvents = await waitForEvents(
        scene,
        defaultChildId,
        events => events.some(event => event.type === 'session/end-seed'),
        'default fork durable seed marker',
      )
      const defaultBody = bodyEvents(defaultEvents)
      expect(defaultBody.slice(0, sourceBody.length)).toEqual(sourceBody)
      expect(defaultBody.slice(sourceBody.length).map(event => event.type)).toEqual(['session/end-seed'])
      expect((defaultEvents.find(event => event.type === 'session') as { isSeeded?: boolean } | undefined)?.isSeeded).toBe(true)
      const defaultInfo = await client.readSessionInfo(defaultChildId)
      expect(defaultInfo.kind).toBe('ok')
      if (defaultInfo.kind === 'ok') expect(defaultInfo.value.isSeeded).toBe(true)
      const defaultPage = await client.readSession(defaultChildId, { maxMessages: 200 })
      expect(defaultPage.kind).toBe('ok')
      if (defaultPage.kind === 'ok') {
        const records = defaultPage.value.records.filter(record => record.type === 'event')
        expect(records.map(record => (record.type === 'event' ? record.event.seq : -1))).toEqual(eventSeqs(defaultBody))
        expect(defaultPage.value.records.some(record => record.type === 'event'
          && record.event.type === 'turn/end')).toBe(true)
      }

      // Explicit earlier cut: the exact inclusive first completed-turn boundary.
      const firstEndIndex = sourceBody.findIndex(event => event.seq === firstTurnEndSeq)
      expect(firstEndIndex).toBeGreaterThanOrEqual(0)
      const explicitPrefix = sourceBody.slice(0, firstEndIndex + 1)
      const explicitFork = await client.forkSession(sourceId, { atSeq: firstTurnEndSeq })
      const explicitChildId = committedSessionId(explicitFork)
      const explicitEvents = await waitForEvents(
        scene,
        explicitChildId,
        events => events.some(event => event.type === 'session/end-seed'),
        'explicit fork durable seed marker',
      )
      const explicitBody = bodyEvents(explicitEvents)
      expect(explicitBody.slice(0, explicitPrefix.length)).toEqual(explicitPrefix)
      expect(explicitBody[explicitPrefix.length]?.type).toBe('session/end-seed')
      expect(explicitBody).toHaveLength(explicitPrefix.length + 1)
      expect(explicitBody.filter(event => event.type === 'turn/end')).toHaveLength(1)

      // The source Session stayed byte-identical across both forks.
      expect(scene.sessionEvents(sourceId)).toEqual(sourceEvents)
      const sourceInfoAfter = await client.readSessionInfo(sourceId)
      expect(sourceInfoAfter).toEqual(sourceInfoBefore)

      // Real official refusals through the installed public entry.
      const missing = await client.forkSession('native-fork-missing-session')
      expect(missing.kind, JSON.stringify(missing)).toBe('rejected')
      if (missing.kind === 'rejected') expect(missing.code).toBe('session/not-found')

      const idsBeforeAbort = new Set(await scene.sessionIds())
      const aborted = new AbortController()
      aborted.abort(new Error('pre-aborted fork signal'))
      const notDispatched = await client.forkSession(sourceId, { signal: aborted.signal })
      expect(notDispatched.kind, JSON.stringify(notDispatched)).toBe('not-dispatched')
      if (notDispatched.kind === 'not-dispatched') expect(notDispatched.code).toBe('NATIVE_FORK_NOT_DISPATCHED')
      expect(new Set(await scene.sessionIds())).toEqual(idsBeforeAbort)

      await session.close()
    } finally {
      await client?.close()
      await scene.stopHost(host)
    }
  } catch (error) {
    primary = error
    throw error
  } finally {
    await attacher.close().catch(() => undefined)
    restoreEnv()
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'Native fork qualification and Scene cleanup both failed')
      }
      throw cleanupError
    }
  }
})
