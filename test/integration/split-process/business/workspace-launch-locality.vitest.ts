/**
 * Split-process business anchor: a real launch-directory object replacement on
 * a SESSIONLESS Host surface, the unauthenticated workspace-object route, and
 * the one explicit Host-workspace verification that authorizes the first
 * Session.
 *
 * The replaced automatic launch proof never authorizes a Host write: the first
 * human submit is refused with zero Session/log writes, the original draft is
 * retained, and the Workspace Browser opens. Only the user's explicit
 * Add-directory + Verify of the recreated Host path authorizes the next
 * create; the retained draft is resubmitted by the user and produces exactly
 * one legal Session/Turn with the recreated Host cwd.
 */

import { mkdirSync, realpathSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  observeComposer,
  readWorkspaceBaseline,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { waitForConfirmedDirectory } from '../../../support/split-process-skills-ui.ts'

const MAX_REFUSAL_BODY_BYTES = 1024

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function composerDraft(frame: string): string | undefined {
  const observation = observeComposer(frame)
  if (observation.kind === 'ambiguous') return undefined
  return observation.kind === 'empty' ? '' : observation.text.trimEnd()
}

async function waitForComposerDraft(
  client: SplitProcessClient,
  expected: string,
  label: string,
  timeoutMs = 60_000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    const draft = composerDraft(await client.text())
    if (draft === expected) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: composer did not hold ${JSON.stringify(expected)} (saw ${JSON.stringify(draft)})`)
    }
    await sleep(25)
  }
}

async function waitForFrame(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: condition not met within ${String(timeoutMs)}ms; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new Error(`refused response body exceeded ${String(maxBytes)} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

function messageText(message: Record<string, any> | undefined): string {
  return (message?.content ?? [])
    .map((part: Record<string, any>) => part?.type === 'text' && typeof part.text === 'string' ? part.text : '')
    .join('')
}

function isHumanUserEvent(event: SessionEvent, prompt: string): boolean {
  return event.type === 'user/message'
    && event.data?.source?.kind === 'user'
    && messageText(event.data) === prompt
}

function eventSeq(event: SessionEvent): number | undefined {
  const seq = (event as Record<string, any>).seq
  return typeof seq === 'number' ? seq : undefined
}

async function waitForCompletedTurn(
  scene: SplitProcessScene,
  sessionId: string,
  prompt: string,
  answer: string,
  label: string,
): Promise<{ user: SessionEvent; turn: number; end: SessionEvent }> {
  const user = await scene.waitForSessionEvent(
    sessionId, 0, event => isHumanUserEvent(event, prompt), `${label}: durable human user/message`)
  const userSeq = eventSeq(user)
  expect(userSeq, `${label}: durable user sequence`).toBeTypeOf('number')
  let start: SessionEvent | undefined
  const started = Date.now()
  while (Date.now() - started < 120_000) {
    start = (scene.sessionEvents(sessionId) ?? [])
      .filter(event => event.type === 'turn/start' && (eventSeq(event) ?? Number.POSITIVE_INFINITY) < userSeq!)
      .at(-1)
    if (start !== undefined) break
    await sleep(25)
  }
  expect(start, `${label}: enclosing turn/start`).toBeDefined()
  const turn = start!.data?.turn
  expect(turn, `${label}: numeric turn identity`).toBeTypeOf('number')
  const end = await scene.waitForSessionEvent(
    sessionId, 0,
    event => event.type === 'turn/end' && event.data?.turn === turn && event.data?.reason?.kind === 'completed',
    `${label}: completed turn/end`,
  )
  await scene.waitForSessionEvent(
    sessionId, 0,
    event => event.type === 'assistant/message' && event.data?.turn === turn && messageText(event.data?.message).includes(answer),
    `${label}: durable assistant answer in the same Turn`,
  )
  return { user, turn: turn as number, end }
}

test('rejects a replaced launch directory on the sessionless first submit and creates one Session only after explicit Host verification', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let host: SplitProcessHostHandle | undefined
  try {
    const rawHostHome = scene.installation.base.env.HOME
    expect(rawHostHome, 'the Scene installation must expose its isolated Host HOME').toBeTypeOf('string')
    const canonicalHostHome = realpathSync(rawHostHome!)
    const launchDir = join(scene.workDir, 'launch-host-workspace')
    mkdirSync(launchDir, { recursive: true, mode: 0o700 })
    const canonicalLaunchCwd = realpathSync(launchDir)
    const originalStat = statSync(canonicalLaunchCwd, { bigint: true })

    host = await scene.startHost()
    const origin = host.ready.localHost?.origin
    const instanceId = host.ready.localHost?.instanceId
    const hostPid = host.ready.localHost?.hostPid
    expect(origin, 'the Host publication must expose its origin').toBeTypeOf('string')
    expect(origin).not.toBe('')
    expect(instanceId, 'the Host publication must expose its instanceId').toBeTypeOf('string')
    expect(instanceId).not.toBe('')
    expect(hostPid, 'the Host publication must expose its hostPid').toBeTypeOf('number')

    const clientHome = join(scene.workDir, 'launch-client-home')
    mkdirSync(clientHome, { recursive: true, mode: 0o700 })
    const client = await scene.startClient({
      label: 'launch-directory-replacement',
      cwd: launchDir,
      home: clientHome,
      cols: 180,
      rows: 40,
      readAuthorityProof: true,
    })
    expect(client.ready.surfaceMounted, 'the real surface did not mount').toBe(true)
    expect(client.ready.sessionOpen, 'a sessionless launch owns a Session').toBe(false)
    await waitForConfirmedDirectory(client, canonicalLaunchCwd, 'initial sessionless Welcome confirmed launch directory')

    // The mount-time automatic candidate really registered the launch
    // Workspace; it owns no Session and no Session log.
    const workspacesBefore = await readWorkspaceBaseline(client, 'launch before replacement', canonicalLaunchCwd)
    expect(workspacesBefore.some(item => item.path === canonicalLaunchCwd && item.sessionIds.length === 0),
      'the automatic launch Workspace is not the registered empty target').toBe(true)
    const sessionsBefore = [...await scene.sessionIds()].sort()
    expect(sessionsBefore, 'the sessionless launch created a Session').toEqual([])
    const logCountBefore = scene.hostSessionLogCount()
    expect(logCountBefore, 'the sessionless launch created a Session log').toBe(0)

    // 1. The workspace-object route is an Owner-only side channel: one
    // unauthenticated request must refuse and leak neither the path nor the
    // directory object identity.
    const routeResponse = await fetch(`${origin!}/api/pi-tui.workspace-object`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instanceId, path: canonicalLaunchCwd }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    expect([401, 403], 'the unauthenticated workspace-object request was admitted').toContain(routeResponse.status)
    const refusalBody = await readBoundedResponseText(routeResponse, MAX_REFUSAL_BODY_BYTES)
    expect(refusalBody).not.toMatch(/"device"|"inode"/u)
    expect(refusalBody).not.toContain(String(originalStat.ino))
    expect(refusalBody).not.toContain(canonicalLaunchCwd)

    // 2. Replace the launch directory object in place under the Scene-owned
    // parent. The automatic proof is bound to the original (dev, ino).
    const displacedDir = join(dirname(canonicalLaunchCwd), 'launch-workspace-original')
    renameSync(canonicalLaunchCwd, displacedDir)
    mkdirSync(canonicalLaunchCwd, { mode: 0o700 })
    const displacedStat = statSync(displacedDir, { bigint: true })
    const replacedStat = statSync(canonicalLaunchCwd, { bigint: true })
    expect(displacedStat.dev).toBe(originalStat.dev)
    expect(displacedStat.ino).toBe(originalStat.ino)
    expect(replacedStat.dev !== originalStat.dev || replacedStat.ino !== originalStat.ino,
      'the recreated launch directory reused the original object identity').toBe(true)

    // 3. A real human submit on the revoked automatic candidate is refused
    // BEFORE any Host Session write; the submission owner restores the exact
    // draft and opens the Workspace Browser.
    const refusedPrompt = 'launch directory replacement must not submit'
    await client.type(refusedPrompt)
    await waitForComposerDraft(client, refusedPrompt, 'typed prompt on the replaced launch directory')
    await client.press('Enter')
    await waitForFrame(client,
      frame => frame.includes('Sessions ·') && frame.includes('Add directory'),
      'the unselected first submit opens the Workspace Browser')
    expect([...await scene.sessionIds()].sort(), 'the refused first submit created a Session').toEqual(sessionsBefore)
    expect(scene.hostSessionLogCount(), 'the refused first submit created a Session log').toBe(logCountBefore)

    // 4. The user explicitly verifies the recreated Host directory through the
    // real inline Host editor. This commits only the next-create Workspace.
    await client.press('Home')
    await waitForFrame(client,
      frame => frame.split('\n').some(line => line.trimStart().startsWith('>') && line.includes('Add directory')),
      'selected Add directory row')
    await client.press('Enter')
    await waitForFrame(client, frame => frame.includes('Host directory:'), 'inline Host editor')
    await client.press('Ctrl+U')
    await waitForFrame(client, frame => {
      const row = frame.split('\n').find(line => line.includes('Host directory:'))
      return row !== undefined && !row.includes(canonicalHostHome)
    }, 'cleared Host home prefill')
    await client.type(canonicalLaunchCwd)
    await waitForFrame(client, frame => frame.includes(canonicalLaunchCwd), 'typed recreated canonical path')
    await client.press('Enter')
    await waitForFrame(client, frame => frame.includes('Directory added:'),
      'the explicit Host verification registered the recreated directory')
    expect([...await scene.sessionIds()].sort(), 'explicit Verify created a Session').toEqual(sessionsBefore)
    expect(scene.hostSessionLogCount(), 'explicit Verify created a Session log').toBe(logCountBefore)

    // 5. Closing the Browser returns the retained draft to the same ordinary
    // sessionless editor. The user, not the test or the product, resubmits it.
    await client.press('Escape')
    await waitForFrame(client, frame => !frame.includes('Sessions ·'),
      'Browser closed back to the sessionless Welcome')
    await waitForConfirmedDirectory(client, canonicalLaunchCwd, 'Welcome confirmed the explicitly verified Host directory')
    await waitForComposerDraft(client, refusedPrompt, 'the refused draft is retained across the explicit verification')

    await client.press('Enter')
    const newSessionId = await scene.waitForNewSessionId(
      new Set(sessionsBefore), 'the explicitly verified post-replacement Session')
    const header = await scene.waitForHostSessionHeader(newSessionId, 'post-replacement durable header')
    expect((header as Record<string, any>).cwd).toBe(canonicalLaunchCwd)
    const settled = await waitForCompletedTurn(
      scene, newSessionId, refusedPrompt, 'stub answer', 'post-replacement')
    expect([...await scene.sessionIds()].sort(), 'the explicit submit created the wrong Session set')
      .toEqual([newSessionId])
    expect(scene.hostSessionLogCount(), 'the explicit submit created a second Session log').toBe(1)
    const finalEvents = scene.sessionEvents(newSessionId) ?? []
    // One legal human occurrence and no non-user replay hidden behind the
    // human-only filter.
    const sameTextOccurrences = finalEvents.filter(event =>
      event.type === 'user/message' && messageText(event.data) === refusedPrompt)
    expect(sameTextOccurrences, 'the retained prompt did not have exactly one occurrence').toHaveLength(1)
    expect(sameTextOccurrences[0]!.data?.source?.kind, 'the retained prompt is not human-sourced').toBe('user')
    expect(finalEvents.some(event => event.type === 'turn/end'
      && event.data?.turn === settled.turn && event.data?.reason?.kind === 'completed'),
    'the explicit Turn did not complete on the Host').toBe(true)

    // 6. Normal Client exit leaves the Host alive; only then the normal Host
    // stop owned by this Scene.
    await client.exitGracefully()
    const exit = await client.close()
    expect(exit.code, 'Client exit code').toBe(0)
    expect(exit.signal).toBeNull()
    const hostAfterClientExit = await scene.hostStatus(host)
    expect(hostAfterClientExit.localHost?.hostPid, 'the Host died with the Client').toBe(hostPid)
    expect(hostAfterClientExit.localHost?.instanceId, 'the Host identity changed with the Client exit').toBe(instanceId)
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, asError(cleanupError)], 'workspace-launch-locality failed and Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
})
