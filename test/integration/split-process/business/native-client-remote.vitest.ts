/**
 * Installed-package Split-process proof for Remote Native Client business
 * owners: retained Session receipts, live interaction final handoff, scoped
 * S/M ownership, Host-path Workspace/Session and real Jobs.
 *
 * REAL: packed installed `@xmoon76/dsh-pi-tui/native-client`, a real Host over
 * the official WebServer/Connection/Gateway stack through a loopback prefix
 * proxy, real Supervisor-owned hidden login and independent SDK child roots.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  type SessionEvent,
} from '../../../support/split-process-fixture.ts'
import {
  installedNativeEntry,
  loadInstalledNativeRemote,
  loginInstalledRemoteViaSupervisor,
  preserveNativeEnvironment,
  remoteAttachOptions,
  startRemoteProxyForHost,
  waitFor,
} from '../../../support/native-remote-fixture.ts'
import { generateNativeRemoteTls, type NativeRemoteProxy } from '../../../support/native-remote-proxy.ts'
import { attachHostWaitInspector, type HostWaitInspector } from '../../../support/native-host-inspector.ts'
import type {
  NativeClient,
  NativeImageAttachmentRef,
  NativeInteractionRef,
  NativeJob,
  NativeJobFollowFrame,
  NativeObservedQuestion,
  NativePromptResult,
  NativeRemoteClient,
  NativeScopedMcpServer,
  NativeSession,
} from '../../../../src/app/remote-process/native-client.ts'

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  readC1WorkEvents(root: string): Record<string, any>[]
  waitForC1WorkEvent(
    root: string,
    predicate: (event: Record<string, any>) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<Record<string, any>>
}

function summarize(result: { readonly kind: string; readonly code?: string }): string {
  return JSON.stringify({ kind: result.kind, ...(result.code === undefined ? {} : { code: result.code }) })
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

async function expectRejectionCode(decision: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown
  try {
    await decision
  } catch (error) {
    caught = error
  }
  assert.ok(caught !== undefined, `expected rejection code ${code}`)
  assert.equal(errorCode(caught), code, `rejection was ${String(caught)}`)
}

function acceptedRequestId(result: NativePromptResult): string {
  expect(result.kind, summarize(result)).toBe('accepted')
  if (result.kind !== 'accepted') throw new Error('unreachable')
  return result.requestId
}

async function createNativeSession(
  scene: SplitProcessScene,
  client: NativeClient | NativeRemoteClient,
  label: string,
): Promise<{
  readonly workspacePath: string
  readonly workspaceId: string
  readonly sessionId: string
  readonly session: NativeSession
}> {
  const workspacePath = join(scene.workDir, `remote-business-${label}-${randomUUID().slice(0, 8)}`)
  mkdirSync(workspacePath, { recursive: true, mode: 0o700 })
  const workspace = await client.createWorkspace(workspacePath)
  expect(workspace.kind, summarize(workspace)).toBe('committed')
  if (workspace.kind !== 'committed') throw new Error('unreachable')
  const created = await client.createSession({
    workspaceId: workspace.value.workspace.workspaceId,
    agentPreset: 'standard',
  })
  expect(created.kind, summarize(created)).toBe('committed')
  if (created.kind !== 'committed') throw new Error('unreachable')
  const opened = await client.openSession(created.value.sessionId)
  expect(opened.kind, summarize(opened)).toBe('ok')
  if (opened.kind !== 'ok') throw new Error('unreachable')
  return {
    workspacePath,
    workspaceId: workspace.value.workspace.workspaceId,
    sessionId: created.value.sessionId,
    session: opened.value,
  }
}

function b1Control(
  host: SplitProcessHostHandle,
  action: string,
  fields: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const controlPath = join(host.workloadRoot!, 'b1-control.json')
  const actionId = `remote-b1-${randomUUID()}`
  const temporary = `${controlPath}.tmp-${actionId}`
  writeFileSync(temporary, JSON.stringify({ actionId, action, ...fields }), { mode: 0o600 })
  renameSync(temporary, controlPath)
  return fixtureHelpers.waitForC1WorkEvent(
    host.workloadRoot!,
    event => event.kind === 'b1-fact' && event.actionId === actionId,
    `B1 control ${action}`,
    180_000,
  )
}

function b1ServerDeclaration(
  host: SplitProcessHostHandle,
  name: string,
  nonce: string,
  proofPath: string,
): NativeScopedMcpServer {
  expect(host.scopedMcpServerPath, 'the B1 Host exposes the real scoped MCP stdio server path').toBeTruthy()
  return {
    name,
    command: process.execPath,
    args: [host.scopedMcpServerPath!],
    env: [
      { name: 'B0_FIXTURE_PROOF', value: proofPath },
      { name: 'B0_SERVER_TAG', value: name },
      { name: 'B0_RUN_NONCE', value: nonce },
    ],
  }
}

interface IpcChild {
  readonly child: ReturnType<typeof spawn>
  readonly stderr: () => string
  send(message: Record<string, unknown>): void
  expectMessage(type: string, timeoutMs?: number): Promise<Record<string, unknown>>
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

function spawnInstalledChild(
  scene: SplitProcessScene,
  envExtra: Record<string, string>,
  script: string,
  label: string,
  timeoutMs = 180_000,
): IpcChild {
  const queued: Record<string, unknown>[] = []
  const waiters: Array<{
    type: string
    resolve: (message: Record<string, unknown>) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
  }> = []
  let stderr = ''
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    env: {
      ...process.env,
      HOME: scene.installation.base.env.HOME,
      DSH_HOME: scene.installation.dshHome,
      SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
      ...envExtra,
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  assert(child.stderr !== null)
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  const failWaiters = (error: Error): void => {
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }
  child.on('message', raw => {
    const message = raw as Record<string, unknown>
    if (message.type === 'error') {
      queued.push(message)
      failWaiters(new Error(`${label}: child error ${JSON.stringify(message)}; stderr=${stderr}`))
      return
    }
    const index = waiters.findIndex(waiter => waiter.type === message.type)
    if (index < 0) {
      queued.push(message)
      return
    }
    const [waiter] = waiters.splice(index, 1)
    clearTimeout(waiter!.timer)
    waiter!.resolve(message)
  })
  child.once('exit', (code, signal) => {
    failWaiters(new Error(`${label}: child exited before the expected message (code=${String(code)}, signal=${String(signal)}); stderr=${stderr}`))
  })
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${label}: child timed out; stderr=${stderr}`))
    }, timeoutMs)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })
  exit.catch(() => undefined)
  const expectMessage = async (type: string, timeoutMs = 120_000): Promise<Record<string, unknown>> => {
    const errorIndex = queued.findIndex(message => message.type === 'error')
    const index = queued.findIndex(message => message.type === type)
    if (errorIndex >= 0 && (index < 0 || errorIndex < index)) {
      const [error] = queued.splice(errorIndex, 1)
      throw new Error(`${label}: child error ${JSON.stringify(error)}; stderr=${stderr}`)
    }
    if (index >= 0) return queued.splice(index, 1)[0]!
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const waiter = {
        type,
        resolve,
        reject,
        timer: setTimeout(() => {
          const position = waiters.indexOf(waiter)
          if (position >= 0) waiters.splice(position, 1)
          reject(new Error(`${label}: timed out waiting for ${type}; stderr=${stderr}`))
        }, timeoutMs),
      }
      waiters.push(waiter)
    })
  }
  return {
    child,
    stderr: () => stderr,
    send: (message) => { child.send(message) },
    expectMessage,
    exit,
  }
}

const PNG_1X1_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

test('Remote retained Session and receipt', { timeout: 600_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let proxy: NativeRemoteProxy | undefined
  let client: NativeRemoteClient | undefined
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'long-turn' })
    proxy = await startRemoteProxyForHost(scene, host, { prefix: '/ui/' })
    const { module } = await loadInstalledNativeRemote(scene)
    const baseUrl = proxy.baseUrl
    await loginInstalledRemoteViaSupervisor(scene, baseUrl, { label: 'retained-login' })
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))
    const created = await createNativeSession(scene, client, 'retained')
    const { workspacePath, sessionId, session } = created
    const observedRequestIds: string[] = []
    const prompt = await session.prompt({
      content: [
        { type: 'text', text: 'Remote retained receipt prompt' },
        { type: 'image', mediaType: 'image/png', bytes: PNG_1X1_BYTES, name: 'remote-retained.png' },
      ],
      onRequestId: requestId => { observedRequestIds.push(requestId) },
    })
    const requestId = acceptedRequestId(prompt)
    expect(observedRequestIds).toEqual([requestId])
    const held = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      'Remote retained held turn',
      60_000,
    )
    expect(held.sessionId).toBe(sessionId)
    const userEvent = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'user/message' && event.data?.source?.rpcId === requestId,
      'retained prompt durable user/message',
    )
    const imageRef = (userEvent.data?.content ?? []).find((part: Record<string, any>) => part.type === 'image')?.attachment as NativeImageAttachmentRef
    expect(imageRef, 'the staged image reference is durable').toBeDefined()
    const stored = await client.readAttachment(sessionId, imageRef)
    expect(stored.kind, summarize(stored)).toBe('ok')
    if (stored.kind === 'ok') {
      expect(stored.value.data.byteLength).toBe(PNG_1X1_BYTES.byteLength)
      expect(Buffer.from(stored.value.data).equals(PNG_1X1_BYTES)).toBe(true)
    }

    // Original raw generation loss retires the retained reference; the
    // accepted receipt remains historical and no new dispatch occurs.
    const eventsBeforeLoss = (scene.sessionEvents(sessionId) ?? []).length
    expect(proxy.terminateMuxSockets()).toBeGreaterThan(0)
    await waitFor('session expired after raw loss', () => client!.status(), result =>
      result.kind === 'unavailable' || (result.kind === 'ok' && result.value.sessionAccess === 'expired'), 60_000)
    const stalePrompt = await session.prompt({ content: [{ type: 'text', text: 'stale prompt after loss' }] })
    expect(stalePrompt.kind, summarize(stalePrompt)).not.toBe('accepted')
    expect(stalePrompt.kind === 'accepted' ? '' : stalePrompt.code).toBe('NATIVE_GENERATION_STALE')
    const reopened = await client.openSession(sessionId)
    expect(reopened.kind, summarize(reopened)).toBe('stale')
    expect((scene.sessionEvents(sessionId) ?? []).slice(eventsBeforeLoss).some(event =>
      event.type === 'user/message' && event.data?.source?.rpcId !== requestId
      && String(event.data?.content ?? '').includes('stale prompt after loss'))).toBe(false)
    // Reference retirement does not cancel or stop the Host turn.
    await waitFor('root passive read after same-Host reconnect', () => client!.listWorkspaces(), result => result.kind === 'ok', 60_000)
    const runningBeforeRelease = await client.readSessionState(sessionId)
    expect(runningBeforeRelease.kind).toBe('ok')
    if (runningBeforeRelease.kind === 'ok') expect(runningBeforeRelease.value.running).toBe(true)
    const releasePath = host.holdReleasePath
    assert.ok(releasePath !== undefined && releasePath !== null)
    writeFileSync(releasePath, 'release\n', { mode: 0o600, flag: 'wx' })
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', 'retained turn/end after detach')
    await client.close()
    client = undefined

    // A fresh root on the same cache recovers the same retained Session and
    // its durable accepted receipt.
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))
    const freshHandle = await client.openSession(sessionId)
    expect(freshHandle.kind, summarize(freshHandle)).toBe('ok')
    if (freshHandle.kind !== 'ok') throw new Error('unreachable')
    const page = await freshHandle.value.history({ maxMessages: 100 })
    expect(page.kind, summarize(page)).toBe('ok')
    if (page.kind === 'ok') {
      expect(page.value.records.some(record => record.type === 'event'
        && record.event.type === 'user/message'
        && (record.event.data as Record<string, any> | undefined)?.source?.rpcId === requestId)).toBe(true)
    }
    expect(workspacePath).toContain('remote-business-retained')
    await freshHandle.value.close()
    await client.close()
    client = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try { await client?.close() } catch { /* primary cleanup owns failure */ }
    try { await proxy?.close() } catch { /* primary cleanup owns failure */ }
    restoreEnv()
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'Remote retained qualification and Scene cleanup both failed')
      throw cleanupError
    }
  }
})

test('Remote live interaction and final handoff', { timeout: 900_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let proxy: NativeRemoteProxy | undefined
  let client: NativeRemoteClient | undefined
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'question' })
    proxy = await startRemoteProxyForHost(scene, host, { prefix: '/ui/' })
    const { module } = await loadInstalledNativeRemote(scene)
    const baseUrl = proxy.baseUrl
    await loginInstalledRemoteViaSupervisor(scene, baseUrl, { label: 'interaction-login' })

    // Callback mode: real Host Question reaches the Remote callback and the
    // exact application result crosses the proxy once with a confirmed reply.
    const callbacks: Array<{ readonly sessionId?: string; readonly question: string }> = []
    const questionSeen = Promise.withResolvers<void>()
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl, {
      onQuestion: async request => {
        callbacks.push({ sessionId: request.sessionId, question: request.questions[0]?.question ?? '' })
        questionSeen.resolve()
        return { answers: [{ id: request.questions[0]!.id, selected: ['Proceed'] }] }
      },
    }))
    const created = await createNativeSession(scene, client, 'interaction-callback')
    const { sessionId, session, workspaceId, workspacePath } = created
    const prompt = await session.prompt({ content: [{ type: 'text', text: 'Remote callback question' }] })
    acceptedRequestId(prompt)
    await Promise.race([
      questionSeen.promise,
      sleep(120_000).then(() => { throw new Error('Remote callback Question was not delivered') }),
    ])
    expect(callbacks.length).toBeGreaterThanOrEqual(1)
    expect(callbacks[0]?.sessionId).toBe(sessionId)
    const settled = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-settled' && event.sessionId === sessionId,
      'Remote callback question-settled',
      120_000,
    )
    expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', 'Remote callback turn/end')
    const resultRequests = () => proxy!.observations.filter(observation =>
      observation.type === 'http_request' && observation.upstreamPath === '/api/$events/result')
    const resultResponses = () => proxy!.observations.filter(observation =>
      observation.type === 'http_response' && observation.path === '/ui/api/$events/result')
    expect(resultRequests().length).toBeGreaterThanOrEqual(1)
    expect(resultRequests().some(observation => typeof observation.result?.eventId === 'string')).toBe(true)
    expect(resultResponses().some(observation => observation.responseOk === true)).toBe(true)
    const callbackResultCount = resultRequests().length
    await session.close()
    await client.close()
    client = undefined

    // Live-query mode: observed-only snapshot, wrong ref performs no outbound
    // result, and the exact ref publishes one confirmed Host result.
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl, {
      interactionMode: 'live-query',
    }))
    const liveCreated = await createNativeSession(scene, client, 'interaction-live')
    const liveSessionId = liveCreated.sessionId
    const liveSession = liveCreated.session
    expect(liveCreated.workspaceId).not.toBe('')
    expect(existsSync(liveCreated.workspacePath) || liveCreated.workspacePath.startsWith(scene.workDir)).toBe(true)
    expect(workspaceId).not.toBe('')
    expect(workspacePath).not.toBe('')
    const livePrompt = await liveSession.prompt({ content: [{ type: 'text', text: 'Remote live-query question' }] })
    acceptedRequestId(livePrompt)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-request' && event.sessionId === liveSessionId,
      'Remote live-query Host question-request',
      120_000,
    )
    const pending = await liveSession.readPendingInteractions({ waitMs: 120_000 })
    expect(pending.kind, summarize(pending)).toBe('ok')
    if (pending.kind !== 'ok') throw new Error('unreachable')
    expect(pending.value.completeness).toBe('observed-only')
    const observed = pending.value.interactions.find(item =>
      item.ref.kind === 'question' && item.ref.sessionId === liveSessionId) as NativeObservedQuestion | undefined
    assert.ok(observed !== undefined, 'the Remote live-query snapshot carries the exact question')
    const ref = observed.ref as NativeInteractionRef
    expect('clientId' in ref).toBe(false)
    const beforeRequests = resultRequests().length
    const wrong = await liveSession.answerQuestion({ ...ref, eventId: randomUUID() }, {
      answers: [{ id: observed.questions[0]!.id, selected: ['Proceed'] }],
    })
    expect(wrong.kind, summarize(wrong)).toBe('not-observed')
    expect(resultRequests().length, 'a not-observed ref must not dispatch a result').toBe(beforeRequests)
    const answer = await liveSession.answerQuestion(ref, {
      answers: [{ id: observed.questions[0]!.id, selected: ['Proceed'] }],
    })
    expect(answer.kind, summarize(answer)).toBe('acknowledged-unconfirmed')
    if (answer.kind === 'acknowledged-unconfirmed') expect(answer.eventId).toBe(ref.eventId)
    const newResults = resultRequests().slice(beforeRequests)
    expect(newResults).toHaveLength(1)
    expect(newResults[0]?.result?.eventId).toBe(ref.eventId)
    await waitFor('live-query result response', () => resultResponses().filter(response =>
      response.status !== undefined && (response.responseOk === true || response.responseOk === false)), responses => responses.length >= 1, 60_000)
    const matchingResponse = resultResponses().findLast(response => response.status !== undefined)
    expect(matchingResponse?.status).toBe(200)
    expect(matchingResponse?.responseOk).toBe(true)
    const liveSettled = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-settled' && event.sessionId === liveSessionId,
      'Remote live-query question-settled',
      120_000,
    )
    expect(liveSettled.answers?.[0]?.selected?.[0]).toBe('Proceed')
    await scene.waitForSessionEvent(liveSessionId, 0, event => event.type === 'turn/end', 'Remote live-query turn/end')
    expect(resultRequests().length).toBe(callbackResultCount + 1)
    await liveSession.close()
    await client.close()
    client = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try { await client?.close() } catch { /* primary cleanup owns failure */ }
    try { await proxy?.close() } catch { /* primary cleanup owns failure */ }
    restoreEnv()
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'Remote interaction qualification and Scene cleanup both failed')
      throw cleanupError
    }
  }
})

test('Remote scoped S and M exact owner', { timeout: 900_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let proxy: NativeRemoteProxy | undefined
  let client: NativeRemoteClient | undefined
  let child: IpcChild | undefined
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'acp-scoped-mcp-b1' })
    proxy = await startRemoteProxyForHost(scene, host, { prefix: '/ui/' })
    const { module } = await loadInstalledNativeRemote(scene)
    const baseUrl = proxy.baseUrl
    const identity = await loginInstalledRemoteViaSupervisor(scene, baseUrl, { label: 'scoped-login' })
    expect(identity.scopeId).toBe(scene.scope.scopeId)
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))
    const created = await createNativeSession(scene, client, 'scoped-owner')
    const { workspacePath, sessionId } = created
    expect(realpathSync(workspacePath)).toBe(workspacePath)
    const sMarker = 'NATIVE_S_A_MARKER'
    const sHandle = await client.openSession(sessionId, { systemPromptAppend: sMarker })
    expect(sHandle.kind, summarize(sHandle)).toBe('ok')
    if (sHandle.kind !== 'ok') throw new Error('unreachable')
    const sPresent = await waitFor('Host prompt section S present', () => b1Control(host, 'prompt-sections', { sessionId }),
      result => result.agentPresent === true && result.hasA === true, 60_000)
    expect(sPresent.hasA).toBe(true)
    const nonce = `remote-b1-${randomUUID().slice(0, 8)}`
    const proofPath = join(host.workloadRoot!, 'remote-b1-server.jsonl')
    const mHandle = await client.openSession(sessionId, {
      mcpServers: [b1ServerDeclaration(host, 'b1scope', nonce, proofPath)],
    })
    expect(mHandle.kind, summarize(mHandle)).toBe('ok')
    if (mHandle.kind !== 'ok') throw new Error('unreachable')
    const probeWithTool = await waitFor('Host scoped M tool present', () => b1Control(host, 'probe', { sessionId }),
      result => Array.isArray(result.toolNames) && result.toolNames.includes('mcp__b1scope__echo'), 120_000)
    expect(probeWithTool.toolNames).toContain('mcp__b1scope__echo')
    const proof = await waitFor('scoped M server start proof', () => {
      if (!existsSync(proofPath)) return []
      return readFileSync(proofPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, any>)
    }, events => events.some(event => event.kind === 'server-start'), 120_000)
    const started = proof.find(event => event.kind === 'server-start')
    expect(realpathSync(String(started?.cwd))).toBe(realpathSync(workspacePath))

    // A second independent public SDK root shares the isolated cache/cookie
    // and opens the same Agent Session without acquiring S or M.
    child = spawnInstalledChild(scene, {
      REMOTE_ENTRY_URL: pathToFileURL(join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'native-client.mjs')).href,
      REMOTE_ANCHOR: scene.installation.anchor,
      REMOTE_BASE_URL: baseUrl,
      REMOTE_SCOPE: scene.scope.scopeId,
      REMOTE_INSTANCE: String(host.ready.localHost.instanceId),
      REMOTE_SESSION: sessionId,
    }, [
      "const module = await import(process.env.REMOTE_ENTRY_URL)",
      "const client = await module.attachRemoteNativeClient({",
      "  dshAnchor: process.env.REMOTE_ANCHOR, profile: 'pi-tui', baseUrl: process.env.REMOTE_BASE_URL,",
      "  expectedScopeId: process.env.REMOTE_SCOPE, expectedInstanceId: process.env.REMOTE_INSTANCE,",
      "})",
      "const opened = await client.openSession(process.env.REMOTE_SESSION)",
      "if (opened.kind !== 'ok') throw new Error('second root open ' + JSON.stringify(opened))",
      "process.send({ type: 'ready' })",
      "process.on('message', async message => {",
      "  if (message.type === 'prompt') {",
      "    const result = await opened.value.prompt({ content: [{ type: 'text', text: message.text }] })",
      "    process.send({ type: 'prompt-result', kind: result.kind, requestId: result.requestId ?? null, code: result.code ?? null })",
      "  } else if (message.type === 'exit') {",
      "    await opened.value.close(); await client.close(); process.exit(0)",
      "  }",
      "})",
    ].join('\n'), 'root-b')
    await child.expectMessage('ready')
    // The second root's plain prompt proves the Agent stays usable while A
    // owns S and M, and the exact S marker is still present for that turn.
    let eventsBefore = (scene.sessionEvents(sessionId) ?? []).length
    child.send({ type: 'prompt', text: `REMOTE_PLAIN_B ${randomUUID().slice(0, 8)}` })
    const bPrompt = await child.expectMessage('prompt-result')
    expect(bPrompt.kind, JSON.stringify(bPrompt)).toBe('accepted')
    await scene.waitForSessionEvent(sessionId, eventsBefore, event => event.type === 'turn/end', 'root B first turn/end')
    const stillPresent = await b1Control(host, 'prompt-sections', { sessionId })
    expect(stillPresent.hasA).toBe(true)
    const stillTool = await b1Control(host, 'probe', { sessionId })
    expect(stillTool.toolNames).toContain('mcp__b1scope__echo')

    // Closing A's retained S handle retires the actual Host S contribution;
    // root B remains usable and the M hold stays live.
    await sHandle.value.close()
    await waitFor('Host prompt section S absent', () => b1Control(host, 'prompt-sections', { sessionId }),
      result => result.agentPresent === true && result.hasA === false, 60_000)
    eventsBefore = (scene.sessionEvents(sessionId) ?? []).length
    child.send({ type: 'prompt', text: `REMOTE_PLAIN_B ${randomUUID().slice(0, 8)}` })
    const bPromptAfterS = await child.expectMessage('prompt-result')
    expect(bPromptAfterS.kind).toBe('accepted')
    await scene.waitForSessionEvent(sessionId, eventsBefore, event => event.type === 'turn/end', 'root B turn/end after S close')
    const afterSCloseTool = await b1Control(host, 'probe', { sessionId })
    expect(afterSCloseTool.toolNames).toContain('mcp__b1scope__echo')

    // Closing A's M handle retires the Host M set before a successor acquires it.
    await mHandle.value.close()
    await waitFor('Host scoped M tool absent', () => b1Control(host, 'probe', { sessionId }),
      result => Array.isArray(result.toolNames) && !result.toolNames.includes('mcp__b1scope__echo'), 120_000)
    eventsBefore = (scene.sessionEvents(sessionId) ?? []).length
    child.send({ type: 'prompt', text: `REMOTE_PLAIN_B ${randomUUID().slice(0, 8)}` })
    const bPromptAfterM = await child.expectMessage('prompt-result')
    expect(bPromptAfterM.kind).toBe('accepted')
    await scene.waitForSessionEvent(sessionId, eventsBefore, event => event.type === 'turn/end', 'root B turn/end after M close')
    const successorMarker = 'NATIVE_S_A_MARKER'
    const successor = await client.openSession(sessionId, { systemPromptAppend: successorMarker })
    expect(successor.kind, summarize(successor)).toBe('ok')
    if (successor.kind !== 'ok') throw new Error('unreachable')
    const successorPresent = await waitFor('Host prompt section successor S present', () => b1Control(host, 'prompt-sections', { sessionId }),
      result => result.agentPresent === true && result.hasA === true, 60_000)
    expect(successorPresent.hasA).toBe(true)
    await successor.value.close()
    await waitFor('Host prompt section successor S absent', () => b1Control(host, 'prompt-sections', { sessionId }),
      result => result.agentPresent === true && result.hasA === false, 60_000)
    child.send({ type: 'exit' })
    const childExit = await child.exit
    expect({ code: childExit.code, signal: childExit.signal }).toEqual({ code: 0, signal: null })
    child = undefined
    await client.close()
    client = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (child !== undefined) {
      try { child.child.kill('SIGKILL') } catch { /* ignored */ }
      await child.exit.catch(() => undefined)
    }
    try { await client?.close() } catch { /* primary cleanup owns failure */ }
    try { await proxy?.close() } catch { /* primary cleanup owns failure */ }
    restoreEnv()
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'Remote scoped qualification and Scene cleanup both failed')
      throw cleanupError
    }
  }
})

test('Remote Workspace Session Jobs and Host-path contract', { timeout: 900_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let proxy: NativeRemoteProxy | undefined
  let client: NativeRemoteClient | undefined
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'job' })
    proxy = await startRemoteProxyForHost(scene, host, { prefix: '/ui/' })
    const { module } = await loadInstalledNativeRemote(scene)
    const baseUrl = proxy.baseUrl
    await loginInstalledRemoteViaSupervisor(scene, baseUrl, { label: 'workspace-login' })
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))

    const workspacePath = join(scene.workDir, `remote-host-path-${randomUUID().slice(0, 8)}`)
    mkdirSync(workspacePath, { recursive: true, mode: 0o700 })
    const workspace = await client.createWorkspace(workspacePath)
    expect(workspace.kind, summarize(workspace)).toBe('committed')
    if (workspace.kind !== 'committed') throw new Error('unreachable')
    expect(workspace.value.workspace.path).toBe(workspacePath)
    const workspaceId = workspace.value.workspace.workspaceId
    const cwdSession = await client.createSession({ cwd: workspacePath, agentPreset: 'standard' })
    expect(cwdSession.kind, summarize(cwdSession)).toBe('committed')
    if (cwdSession.kind !== 'committed') throw new Error('unreachable')
    const cwdInfo = await client.readSessionInfo(cwdSession.value.sessionId)
    expect(cwdInfo.kind).toBe('ok')
    if (cwdInfo.kind === 'ok') expect(cwdInfo.value.cwd).toBe(workspacePath)
    await expectRejectionCode(client.createSession({ workspaceId, cwd: workspacePath }), 'NATIVE_CLIENT_INVALID_INPUT')
    const workspaceSession = await client.createSession({ workspaceId, agentPreset: 'standard' })
    expect(workspaceSession.kind, summarize(workspaceSession)).toBe('committed')
    if (workspaceSession.kind !== 'committed') throw new Error('unreachable')
    const sessionId = workspaceSession.value.sessionId
    const roster = await client.listWorkspaces()
    expect(roster.kind).toBe('ok')
    if (roster.kind === 'ok') {
      const row = roster.value.items.find(item => item.workspaceId === workspaceId)
      expect(row?.sessionIds).toContain(sessionId)
    }
    const opened = await client.openSession(sessionId)
    expect(opened.kind, summarize(opened)).toBe('ok')
    if (opened.kind !== 'ok') throw new Error('unreachable')
    const session = opened.value

    const observedJobs: NativeJob[] = []
    const jobSnapshots: Array<readonly NativeJob[]> = []
    const unsubscribe = client.observeJobs(sessionId, result => {
      if (result.kind === 'ok') {
        jobSnapshots.push(result.value)
        for (const job of result.value) if (!observedJobs.some(seen => seen.id === job.id)) observedJobs.push(job)
      }
    })
    const prompt = await session.prompt({ content: [{ type: 'text', text: 'native-resource-job-start remote job one' }] })
    acceptedRequestId(prompt)
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', 'job prompt turn/end')
    const registered = await fixtureHelpers.waitForC1WorkEvent(
      host.jobWorkRoot!,
      event => event.kind === 'job-event' && event.event === 'registered',
      'Remote job registered',
      120_000,
    )
    const jobId = String(registered.jobId)
    expect(jobId).not.toBe('')
    await waitFor('observeJobs roster contains the running job', () => observedJobs, jobs => jobs.some(job => job.id === jobId), 60_000)
    const frames: NativeJobFollowFrame[] = []
    const follow = client.followJob(sessionId, jobId, { from: 0 })
    const reader = (async () => {
      for await (const frame of follow) {
        expect(frame.kind, summarize(frame)).toBe('ok')
        if (frame.kind !== 'ok') break
        frames.push(frame.value)
        if (frame.value.type === 'status') break
      }
    })()
    await waitFor('followJob opened frame', () => frames, list => list.some(frame => frame.type === 'opened'), 60_000)
    const openedFrame = frames.find(frame => frame.type === 'opened')
    expect(openedFrame?.type === 'opened' ? openedFrame.job.id : '').toBe(jobId)
    writeFileSync(join(host.jobWorkRoot!, 'job.release'), 'release\n', { mode: 0o600, flag: 'wx' })
    await reader
    const statusFrame = frames.findLast(frame => frame.type === 'status')
    assert.ok(statusFrame !== undefined && statusFrame.type === 'status', 'followJob yielded no terminal status')
    expect(statusFrame.job.id).toBe(jobId)
    expect(['completed', 'killed', 'failed']).toContain(statusFrame.job.status)
    const outputText = frames.filter(frame => frame.type === 'output')
      .flatMap(frame => frame.type === 'output' ? frame.chunks.map(chunk => chunk.text) : []).join('')
    expect(outputText).toContain('native-job-prefix-多字节')
    expect(outputText).toContain('c1-job-done')
    const stopFinished = await client.stopJob(sessionId, jobId)
    expect(stopFinished.kind, summarize(stopFinished)).toBe('accepted')
    if (stopFinished.kind === 'accepted') expect(stopFinished.value.outcome).toBe('already-finished')
    // Actual human stop admission on a second running background Job.
    const secondOpened = await client.openSession(cwdSession.value.sessionId)
    expect(secondOpened.kind, summarize(secondOpened)).toBe('ok')
    if (secondOpened.kind !== 'ok') throw new Error('unreachable')
    const secondSession = secondOpened.value
    const secondPrompt = await secondSession.prompt({ content: [{ type: 'text', text: 'native-resource-job-start remote job two' }] })
    acceptedRequestId(secondPrompt)
    await scene.waitForSessionEvent(cwdSession.value.sessionId, 0, event => event.type === 'turn/end', 'second job prompt turn/end')
    const secondRegistered = await waitFor('second Remote job registered', () =>
      fixtureHelpers.readC1WorkEvents(host.jobWorkRoot!).filter(event => event.kind === 'job-event' && event.event === 'registered'),
      events => events.some(event => event.jobId !== jobId), 120_000)
    const secondJobId = String(secondRegistered.find(event => event.kind === 'job-event' && event.event === 'registered' && event.jobId !== jobId)?.jobId)
    expect(secondJobId).not.toBe(jobId)
    const stopped = await client.stopJob(cwdSession.value.sessionId, secondJobId)
    expect(stopped.kind, summarize(stopped)).toBe('accepted')
    if (stopped.kind === 'accepted') expect(['requested', 'already-finished']).toContain(stopped.value.outcome)
    await fixtureHelpers.waitForC1WorkEvent(
      host.jobWorkRoot!,
      event => event.kind === 'job-event' && event.jobId === secondJobId && event.event === 'settled',
      'second Remote job settled after stop',
      120_000,
    )
    unsubscribe()
    await secondSession.close()
    await session.close()
    await client.close()
    client = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try { await client?.close() } catch { /* primary cleanup owns failure */ }
    try { await proxy?.close() } catch { /* primary cleanup owns failure */ }
    restoreEnv()
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'Remote workspace/jobs qualification and Scene cleanup both failed')
      throw cleanupError
    }
  }
})

const WAIT_CARRIER_CHILD_SCRIPT = [
  "const module = await import(process.env.REMOTE_ENTRY_URL)",
  "const inbox = []",
  "const waiters = []",
  "const next = type => new Promise((resolve, reject) => {",
  "  const index = inbox.findIndex(message => message.type === type)",
  "  if (index >= 0) { resolve(inbox.splice(index, 1)[0]); return }",
  "  const waiter = { type, resolve, reject }",
  "  waiters.push(waiter)",
  "  setTimeout(() => { const position = waiters.indexOf(waiter); if (position >= 0) waiters.splice(position, 1); reject(new Error('timed out waiting for ' + type)) }, 120000)",
  "})",
  "let activeAbort",
  "let client",
  "let handle",
  "let sessionId",
  "process.on('message', message => {",
  "  if (message.type === 'abort-now') {",
  "    if (activeAbort) activeAbort.abort(new Error('remote wait carrier cancelled by caller'))",
  "    return",
  "  }",
  "  if (message.type === 'state-check') {",
  "    if (client !== undefined && sessionId !== undefined) {",
  "      void client.readSessionState(sessionId).then(result => { process.send({ type: 'state-check-result', label: message.label, kind: result.kind, running: result.kind === 'ok' ? result.value.running : null, code: result.kind === 'ok' ? null : result.code }) }, error => { process.send({ type: 'error', code: error?.code ?? null, message: String(error?.message ?? error) }) })",
  "    }",
  "    return",
  "  }",
  "  const index = waiters.findIndex(waiter => waiter.type === message.type)",
  "  if (index >= 0) waiters.splice(index, 1)[0].resolve(message)",
  "  else inbox.push(message)",
  "})",
  "try {",
  "  client = await module.attachRemoteNativeClient({",
  "    dshAnchor: process.env.REMOTE_ANCHOR,",
  "    profile: 'pi-tui',",
  "    baseUrl: process.env.REMOTE_BASE_URL,",
  "    expectedScopeId: process.env.REMOTE_SCOPE,",
  "    expectedInstanceId: process.env.REMOTE_INSTANCE,",
  "  })",
  "  const workspace = await client.createWorkspace(process.env.REMOTE_WORKSPACE_PATH)",
  "  if (workspace.kind !== 'committed') throw new Error('createWorkspace ' + JSON.stringify(workspace))",
  "  const created = await client.createSession({ workspaceId: workspace.value.workspace.workspaceId, agentPreset: 'standard' })",
  "  if (created.kind !== 'committed') throw new Error('createSession ' + JSON.stringify(created))",
  "  sessionId = created.value.sessionId",
  "  handle = await client.openSession(sessionId)",
  "  if (handle.kind !== 'ok') throw new Error('openSession ' + JSON.stringify(handle))",
  "  const prompt = await handle.value.prompt({ content: [{ type: 'text', text: 'remote wait carrier held turn' }] })",
  "  if (prompt.kind !== 'accepted') throw new Error('prompt ' + JSON.stringify(prompt))",
  "  process.send({ type: 'ready', sessionId })",
  "  await next('cancel-start')",
  "  activeAbort = new AbortController()",
  "  process.send({ type: 'cancel-wait-starting' })",
  "  const cancel0 = Date.now()",
  "  const cancelResult = await client.waitSession(sessionId, { timeoutMs: 330000, afterSeq: 0, maxMessages: 1, signal: activeAbort.signal })",
  "  process.send({ type: 'cancel-result', kind: cancelResult.kind, code: cancelResult.kind === 'ok' ? null : cancelResult.code, elapsedMs: Date.now() - cancel0 })",
  "  activeAbort = undefined",
  "  const cancelState = await client.readSessionState(sessionId)",
  "  process.send({ type: 'cancel-state', kind: cancelState.kind, running: cancelState.kind === 'ok' ? cancelState.value.running : null })",
  "  await next('timeout-start')",
  "  const timeout0 = Date.now()",
  "  const timeoutResult = await client.waitSession(sessionId, { timeoutMs: 1200, afterSeq: 0, maxMessages: 1 })",
  "  process.send({ type: 'timeout-result', kind: timeoutResult.kind, reason: timeoutResult.kind === 'ok' ? timeoutResult.value.reason : null, running: timeoutResult.kind === 'ok' ? timeoutResult.value.state.running : null, elapsedMs: Date.now() - timeout0, code: timeoutResult.kind === 'ok' ? null : timeoutResult.code })",
  "  await next('long-start')",
  "  process.send({ type: 'long-wait-starting' })",
  "  const long0 = Date.now()",
  "  const longResult = await client.waitSession(sessionId, { timeoutMs: 330000, afterSeq: 0, maxMessages: 1 })",
  "  if (longResult.kind === 'ok') {",
  "    process.send({ type: 'long-result', kind: 'ok', reason: longResult.value.reason, running: longResult.value.state.running, truncated: longResult.value.output.truncated, recordCount: longResult.value.output.records.length, elapsedMs: Date.now() - long0 })",
  "  } else {",
  "    process.send({ type: 'long-result', kind: longResult.kind, code: longResult.code, elapsedMs: Date.now() - long0 })",
  "  }",
  "  const afterLong = await client.readSessionState(sessionId)",
  "  process.send({ type: 'state-after-long', kind: afterLong.kind, running: afterLong.kind === 'ok' ? afterLong.value.running : null })",
  "  await next('exit')",
  "  await handle.value.close(); handle = undefined",
  "  await client.close(); client = undefined",
  "  process.exit(0)",
  "} catch (error) {",
  "  process.send({ type: 'error', code: typeof error?.code === 'string' ? error.code : null, message: String(error?.message ?? error) })",
  "  try { if (handle !== undefined) await handle.value?.close?.() } catch {}",
  "  try { if (client !== undefined) await client.close() } catch {}",
  "  process.exit(1)",
  "}",
].join('\n')

async function probeHttpsWithoutCa(
  scene: SplitProcessScene,
  baseUrl: string,
  instanceId: string,
): Promise<{ readonly ok: boolean; readonly code: string | null; readonly name: string | null; readonly message: string }> {
  const script = [
    "const module = await import(process.env.REMOTE_ENTRY_URL)",
    "try {",
    "  const client = await module.attachRemoteNativeClient({ dshAnchor: process.env.REMOTE_ANCHOR, profile: 'pi-tui', baseUrl: process.env.REMOTE_BASE_URL, expectedScopeId: process.env.REMOTE_SCOPE, expectedInstanceId: process.env.REMOTE_INSTANCE })",
    "  await client.close()",
    "  process.stdout.write(JSON.stringify({ ok: true, code: null, name: null, message: '' }) + '\\n')",
    "} catch (error) {",
    "  process.stdout.write(JSON.stringify({ ok: false, code: typeof error?.code === 'string' ? error.code : null, name: typeof error?.name === 'string' ? error.name : null, message: String(error?.message ?? error) }) + '\\n')",
    "}",
  ].join('\n')
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: scene.installation.base.env.HOME,
    DSH_HOME: scene.installation.dshHome,
    SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
    REMOTE_ENTRY_URL: pathToFileURL(installedNativeEntry(scene)).href,
    REMOTE_ANCHOR: scene.installation.anchor,
    REMOTE_BASE_URL: baseUrl,
    REMOTE_SCOPE: scene.scope.scopeId,
    REMOTE_INSTANCE: instanceId,
  }
  delete env.NODE_EXTRA_CA_CERTS
  delete env.NODE_TLS_REJECT_UNAUTHORIZED
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    env: env as NodeJS.ProcessEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', chunk => { stdout += String(chunk) })
  child.stderr?.on('data', chunk => { stderr += String(chunk) })
  const exit = await new Promise<{ code: number | null }>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('HTTPS negative child timed out')) }, 60_000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', code => { clearTimeout(timer); resolve({ code }) })
  })
  expect(exit.code, `HTTPS negative child failed to execute: ${stderr}`).toBe(0)
  const line = stdout.trim().split('\n').at(-1) ?? '{}'
  return JSON.parse(line) as { ok: boolean; code: string | null; name: string | null; message: string }
}

async function runRemoteWaitCarrierCase(kind: 'http' | 'https'): Promise<void> {
  const scene = await createSplitProcessScene()
  let proxy: NativeRemoteProxy | undefined
  let inspector: HostWaitInspector | undefined
  let child: IpcChild | undefined
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'long-turn', inspectWait: true })
    expect(host.inspectEndpoint, 'the supervised Host announced its loopback inspector').toBeTruthy()
    inspector = await attachHostWaitInspector(host.inspectEndpoint!, { label: `wait-${kind}` })
    expect(inspector.diagnostics.locationCount).toBe(1)
    expect(inspector.diagnostics.breakLineText).toContain('await nextStatePromise.catch')
    let tls: { readonly caPath: string; readonly certPath: string; readonly keyPath: string } | undefined
    if (kind === 'https') {
      tls = await generateNativeRemoteTls(join(scene.workDir, 'tls'))
      proxy = await startRemoteProxyForHost(scene, host, {
        prefix: '/ui/',
        tls: { keyPath: tls.keyPath, certPath: tls.certPath },
      })
    } else {
      proxy = await startRemoteProxyForHost(scene, host, { prefix: '/ui/' })
    }
    const baseUrl = proxy.baseUrl
    const login = await scene.remoteQualificationStart({
      mode: 'native-login',
      baseUrl,
      label: `wait-${kind}-login`,
      ...(tls === undefined ? {} : { caCertPath: tls.caPath }),
    })
    expect(login.action).toBe('login')
    expect(login.result?.kind).toBe('persisted')
    if (tls !== undefined) {
      const rejected = await probeHttpsWithoutCa(scene, baseUrl, String(host.ready.localHost.instanceId))
      expect(rejected.ok, 'an SDK Node without the test CA accepted the test certificate').toBe(false)
      expect(rejected.code, JSON.stringify(rejected)).toBe('HOST_UNRESPONSIVE')
    }
    const workspacePath = join(scene.workDir, `wait-${kind}-workspace-${randomUUID().slice(0, 8)}`)
    mkdirSync(workspacePath, { recursive: true, mode: 0o700 })
    child = spawnInstalledChild(scene, {
      REMOTE_ENTRY_URL: pathToFileURL(installedNativeEntry(scene)).href,
      REMOTE_ANCHOR: scene.installation.anchor,
      REMOTE_BASE_URL: baseUrl,
      REMOTE_SCOPE: scene.scope.scopeId,
      REMOTE_INSTANCE: String(host.ready.localHost.instanceId),
      REMOTE_WORKSPACE_PATH: workspacePath,
      ...(tls === undefined ? {} : { NODE_EXTRA_CA_CERTS: tls.caPath }),
    }, WAIT_CARRIER_CHILD_SCRIPT, `wait-${kind}`, 600_000)
    const ready = await child.expectMessage('ready')
    const sessionId = String(ready.sessionId)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      `${kind} wait held turn`,
      60_000,
    )
    const waitRequests = (): number => proxy!.observations.filter(observation =>
      observation.type === 'http_request' && observation.method === 'POST'
      && observation.path === '/ui/api/session/wait'
      && observation.upstreamPath === '/api/session/wait').length
    expect(waitRequests()).toBe(0)

    // Caller cancellation after one real POST: the Host waiter must dispose
    // its listener and timer, pause at its real cleanup line and keep running.
    child.send({ type: 'cancel-start' })
    await child.expectMessage('cancel-wait-starting')
    await waitFor(`${kind} cancel wait POST observed`, () => waitRequests(), count => count === 1, 30_000)
    // Let the forwarded wait enter the Host handler before the caller aborts;
    // the proxy observes the real POST first, and the Host witness proves the
    // actual wait finally-disposal pause.
    await sleep(250)
    child.send({ type: 'abort-now' })
    const cancelResult = await child.expectMessage('cancel-result')
    expect(cancelResult.kind, JSON.stringify(cancelResult)).toBe('unavailable')
    expect(cancelResult.code).toBe('NATIVE_READ_CANCELLED')
    const witness = await inspector.waitForEvent(event =>
      event.sessionId === sessionId
      && event.signalAborted
      && event.listenerClosed
      && event.disposersLeft === 0
      && event.listenerSignalAborted === true
      && event.timerSignalAborted === true, `${kind} cancelled Host wait cleanup witness`, 30_000)
    expect(witness.functionName).toBe('wait')
    const cancelState = await child.expectMessage('cancel-state')
    expect(cancelState.kind).toBe('ok')
    expect(cancelState.running).toBe(true)
    expect(waitRequests()).toBe(1)
    child.send({ type: 'state-check', label: 'after-cancel' })
    const stateAfterCancel = await child.expectMessage('state-check-result')
    expect(stateAfterCancel.kind).toBe('ok')
    expect(stateAfterCancel.running).toBe(true)

    // Official Host timeout control: real 200 result with reason timeout.
    child.send({ type: 'timeout-start' })
    const timeoutResult = await child.expectMessage('timeout-result')
    expect(timeoutResult.kind, JSON.stringify(timeoutResult)).toBe('ok')
    expect(timeoutResult.reason).toBe('timeout')
    expect(timeoutResult.running).toBe(true)
    expect(typeof timeoutResult.elapsedMs).toBe('number')
    expect(timeoutResult.elapsedMs as number).toBeGreaterThanOrEqual(1_000)
    expect(timeoutResult.elapsedMs as number).toBeLessThan(5_000)
    expect(waitRequests()).toBe(2)

    // Real long wait (> old 300s header timeout): one exact POST, unrelated
    // unary while held, Host turn released by the actual fixture barrier.
    child.send({ type: 'long-start' })
    await child.expectMessage('long-wait-starting')
    const longStarted = Date.now()
    await waitFor(`${kind} long wait POST observed`, () => waitRequests(), count => count === 3, 30_000)
    child.send({ type: 'state-check', label: 'during-long' })
    const during = await child.expectMessage('state-check-result', 30_000)
    expect(during.kind).toBe('ok')
    expect(during.running).toBe(true)
    const remaining = longStarted + 303_000 - Date.now()
    if (remaining > 0) await sleep(remaining)
    const releasePath = host.holdReleasePath
    assert.ok(releasePath !== undefined && releasePath !== null)
    writeFileSync(releasePath, 'release\n', { mode: 0o600, flag: 'wx' })
    const longResult = await child.expectMessage('long-result', 120_000)
    expect(longResult.kind, JSON.stringify(longResult)).toBe('ok')
    expect(longResult.elapsedMs as number).toBeGreaterThanOrEqual(300_000)
    expect(longResult.reason).not.toBe('timeout')
    expect(longResult.running, 'the held Host turn ended after release').toBe(false)
    expect(longResult.recordCount as number).toBeLessThanOrEqual(1)
    expect(typeof longResult.truncated).toBe('boolean')
    expect(waitRequests()).toBe(3)
    const afterLong = await child.expectMessage('state-after-long')
    expect(afterLong.kind).toBe('ok')
    expect(afterLong.running).toBe(false)
    child.send({ type: 'state-check', label: 'after-long' })
    const afterCheck = await child.expectMessage('state-check-result')
    expect(afterCheck.kind).toBe('ok')
    expect(afterCheck.running).toBe(false)
    const waitResponses = proxy.observations.filter(observation =>
      observation.type === 'http_response' && observation.method === 'POST'
      && observation.path === '/ui/api/session/wait' && observation.status === 200)
    expect(waitResponses.length).toBeGreaterThanOrEqual(2)
    const waitAborts = proxy.observations.filter(observation =>
      observation.type === 'http_aborted' && observation.method === 'POST'
      && observation.path === '/ui/api/session/wait')
    expect(waitAborts.length).toBeGreaterThanOrEqual(1)
    child.send({ type: 'exit' })
    const exit = await child.exit
    expect({ code: exit.code, signal: exit.signal }).toEqual({ code: 0, signal: null })
    child = undefined
    await inspector.close()
    inspector = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (child !== undefined) {
      try { child.child.kill('SIGKILL') } catch { /* ignored */ }
      await child.exit.catch(() => undefined)
    }
    try { await inspector?.close() } catch { /* primary cleanup owns failure */ }
    try { await proxy?.close() } catch { /* primary cleanup owns failure */ }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], `Remote ${kind} wait qualification and Scene cleanup both failed`)
      throw cleanupError
    }
  }
}

test('Remote exact HTTP long wait and cancellation', { timeout: 900_000 }, async () => {
  await runRemoteWaitCarrierCase('http')
})

test('Remote exact HTTPS prefix long wait and cancellation', { timeout: 900_000 }, async () => {
  await runRemoteWaitCarrierCase('https')
})

test('Remote background renewal uses the real cache CAS and accelerated metadata', { timeout: 600_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let proxy: NativeRemoteProxy | undefined
  let client: NativeRemoteClient | undefined
  let releaseRenewalHold: (() => void) | undefined
  let primary: unknown
  try {
    const host = await scene.startHost()
    proxy = await startRemoteProxyForHost(scene, host, { prefix: '/ui/' })
    const baseUrl = proxy.baseUrl
    let rewriteApplied = false
    let expiresPreserved = false
    proxy.rewriteNextResponseHeader(
      facts => facts.method === 'GET' && facts.upstreamPath === '/' && facts.queryKeys.includes('token'),
      headers => {
        const raw = headers['set-cookie']
        const cookies = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
        const rewritten = cookies.map(cookie => cookie.replace(/Max-Age=(\d+)/iu, (match, value: string) => {
          if (Number(value) > 120) {
            rewriteApplied = true
            return 'Max-Age=120'
          }
          return match
        }))
        if (rewritten.some(cookie => /Expires=/iu.test(cookie))) expiresPreserved = true
        headers['set-cookie'] = Array.isArray(raw) ? rewritten : rewritten[0]
      },
    )
    const login = await scene.remoteQualificationStart({
      mode: 'native-login',
      baseUrl,
      label: 'renewal-login',
    })
    expect(login.result?.kind).toBe('persisted')
    expect(rewriteApplied, 'the accelerated Max-Age metadata fault did not apply to the real BrowserAuth 303 mint').toBe(true)
    expect(expiresPreserved, 'the signed cookie Expires metadata was not left untouched').toBe(true)
    const cachePath = join(scene.installation.dshHome, 'pi-tui-remote', 'credentials.json')
    const hashCache = (): string => createHash('sha256').update(readFileSync(cachePath)).digest('hex')
    const readCacheMetadata = (): { readonly revision: string; readonly maxAgeMs: number; readonly expiresAtMs: number; readonly updatedAtMs: number } => {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as Record<string, Record<string, unknown>>
      const record = parsed[baseUrl]
      assert.ok(record !== undefined, 'the renewal cache entry is missing')
      return {
        revision: String(record.revision),
        maxAgeMs: Number(record.maxAgeMs),
        expiresAtMs: Number(record.expiresAtMs),
        updatedAtMs: Number(record.updatedAtMs),
      }
    }
    const initialMetadata = readCacheMetadata()
    expect(initialMetadata.maxAgeMs).toBe(120_000)
    expect(initialMetadata.expiresAtMs - initialMetadata.updatedAtMs).toBe(120_000)
    const initialHash = hashCache()

    const { module } = await loadInstalledNativeRemote(scene)
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))
    const attached = client.status()
    expect(attached.kind).toBe('ok')
    if (attached.kind === 'ok') expect(attached.value.sessionAccess).toBe('current')
    const attachedAt = Date.now()
    const renewalHold = proxy.holdNext(
      facts => facts.method === 'GET' && facts.upstreamPath === '/' && facts.queryKeys.includes('token'),
      { phase: 'response' },
    )
    releaseRenewalHold = renewalHold.release
    await Promise.race([
      renewalHold.whenHeld,
      sleep(100_000).then(() => { throw new Error('the real half-life renewal request did not arrive') }),
    ])
    const elapsedToRenewal = Date.now() - attachedAt
    expect(elapsedToRenewal, 'the accelerated 120s metadata must schedule renewal near its 60s half-life').toBeGreaterThanOrEqual(50_000)
    expect(elapsedToRenewal).toBeLessThan(90_000)
    // Held before the real 303 response reaches the Client: no memory/cache advance yet.
    expect(hashCache()).toBe(initialHash)
    const during = client.status()
    expect(during.kind).toBe('ok')
    if (during.kind === 'ok') expect(during.value.sessionAccess).toBe('current')
    renewalHold.release()
    releaseRenewalHold = undefined
    await waitFor('renewal cache revision CAS commit', () => hashCache(), hash => hash !== initialHash, 20_000)
    const renewedMetadata = readCacheMetadata()
    expect(renewedMetadata.revision).not.toBe(initialMetadata.revision)
    expect(renewedMetadata.maxAgeMs, 'the actual renewal 303 was not metadata-rewritten').toBeGreaterThan(120_000)
    expect(renewedMetadata.expiresAtMs - renewedMetadata.updatedAtMs).toBe(renewedMetadata.maxAgeMs)
    const after = client.status()
    expect(after.kind).toBe('ok')
    if (after.kind === 'ok') expect(after.value.sessionAccess).toBe('current')
    const workspaces = await client.listWorkspaces()
    expect(workspaces.kind, summarize(workspaces)).toBe('ok')
    const exchangeRequests = proxy.observations.filter(observation =>
      observation.type === 'http_request' && observation.method === 'GET'
      && observation.upstreamPath === '/' && observation.queryKeys?.includes('token') === true)
    expect(exchangeRequests.length).toBe(2)
    const exchangeResponses = proxy.observations.filter(observation =>
      observation.type === 'http_response' && observation.method === 'GET'
      && observation.path === '/ui/' && observation.status === 303)
    expect(exchangeResponses.length).toBe(2)
    await client.close()
    client = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try { releaseRenewalHold?.() } catch { /* ignored */ }
    try { await client?.close() } catch { /* primary cleanup owns failure */ }
    try { await proxy?.close() } catch { /* primary cleanup owns failure */ }
    restoreEnv()
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'Remote renewal qualification and Scene cleanup both failed')
      throw cleanupError
    }
  }
})

test('Remote prompt receipts survive raw retirement and lost ACKs without replay', { timeout: 600_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let proxy: NativeRemoteProxy | undefined
  let client: NativeRemoteClient | undefined
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'long-turn' })
    proxy = await startRemoteProxyForHost(scene, host, { prefix: '/ui/' })
    const { module } = await loadInstalledNativeRemote(scene)
    const baseUrl = proxy.baseUrl
    await loginInstalledRemoteViaSupervisor(scene, baseUrl, { label: 'receipt-login' })
    const isPromptRequest = (observation: {
      readonly type: string
      readonly method?: string
      readonly upstreamPath?: string
    }): boolean => observation.type === 'http_request'
      && observation.method === 'POST'
      && (observation.upstreamPath === '/api/session/prompt'
        || observation.upstreamPath === '/api/session/prompt/')
    const promptRequestCount = (): number => proxy!.observations.filter(isPromptRequest).length
    const durableUserMessages = (sessionId: string, requestId: string): number =>
      (scene.sessionEvents(sessionId) ?? []).filter(event => event.type === 'user/message'
        && event.data?.source?.rpcId === requestId).length
    const releasePath = host.holdReleasePath
    assert.ok(releasePath !== undefined && releasePath !== null)
    let barrierReleased = false
    const releaseTurnBarrier = (): void => {
      if (barrierReleased) return
      barrierReleased = true
      writeFileSync(releasePath, 'release\n', { mode: 0o600, flag: 'wx' })
    }

    // 1. The Held ACK after Host commit plus a suppressed WS observation:
    //    terminating the mux retires the retained reference and disposes the
    //    official submission before the real accepted reply is released.
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))
    const held = await createNativeSession(scene, client, 'held-ack')
    expect(proxy.suppressMuxDownlink()).toBeGreaterThan(0)
    const heldAck = proxy.holdNext(
      facts => facts.method === 'POST' && facts.upstreamPath === '/api/session/prompt',
      { phase: 'response' },
    )
    let heldRequestId = ''
    const heldPrompt = held.session.prompt({
      content: [{ type: 'text', text: `remote held-ack ${randomUUID()}` }],
      onRequestId: requestId => { heldRequestId = requestId },
    })
    await Promise.race([
      heldAck.whenHeld,
      sleep(60_000).then(() => { throw new Error('the held prompt ACK was not produced by the real Host') }),
    ])
    expect(heldRequestId).not.toBe('')
    await scene.waitForSessionEvent(
      held.sessionId,
      0,
      event => event.type === 'user/message' && event.data?.source?.rpcId === heldRequestId,
      'durable user/message before the held ACK',
      60_000,
    )
    const heldSnapshot = held.session.snapshot()
    expect(heldSnapshot.kind, summarize(heldSnapshot)).toBe('ok')
    if (heldSnapshot.kind === 'ok') {
      expect(heldSnapshot.value.pendingSubmissions.some(item => item.requestId === heldRequestId),
        'the suppressed mux downlink must prevent the observed acceptance echo').toBe(false)
    }
    expect(proxy.terminateMuxSockets()).toBeGreaterThan(0)
    await waitFor('raw generation retired before releasing the held ACK', () => client!.status(), result =>
      result.kind === 'unavailable' || (result.kind === 'ok' && result.value.sessionAccess !== 'current'), 60_000)
    heldAck.release()
    const heldResult = await heldPrompt
    expect(heldResult.kind, summarize(heldResult)).toBe('accepted')
    if (heldResult.kind === 'accepted') expect(heldResult.requestId).toBe(heldRequestId)
    expect(promptRequestCount()).toBe(1)
    expect(durableUserMessages(held.sessionId, heldRequestId)).toBe(1)
    releaseTurnBarrier()
    await scene.waitForSessionEvent(held.sessionId, 0, event => event.type === 'turn/end', 'held-ack turn/end', 60_000)
    await client.close()
    client = undefined

    // 2. Lost ACK with no observed acceptance: the committed Host write stays
    //    unknown, carries the original requestId and is never replayed.
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))
    const lost = await createNativeSession(scene, client, 'lost-ack')
    expect(proxy.suppressMuxDownlink()).toBeGreaterThan(0)
    const lostAck = proxy.holdNext(
      facts => facts.method === 'POST' && facts.upstreamPath === '/api/session/prompt',
      { phase: 'response' },
    )
    let lostRequestId = ''
    const requestsBeforeLost = promptRequestCount()
    const lostPrompt = lost.session.prompt({
      content: [{ type: 'text', text: `remote lost-ack ${randomUUID()}` }],
      onRequestId: requestId => { lostRequestId = requestId },
    })
    await Promise.race([
      lostAck.whenHeld,
      sleep(60_000).then(() => { throw new Error('the lost prompt ACK was not produced by the real Host') }),
    ])
    expect(lostRequestId).not.toBe('')
    await scene.waitForSessionEvent(
      lost.sessionId,
      0,
      event => event.type === 'user/message' && event.data?.source?.rpcId === lostRequestId,
      'durable user/message before the lost ACK',
      60_000,
    )
    const lostSnapshot = lost.session.snapshot()
    expect(lostSnapshot.kind, summarize(lostSnapshot)).toBe('ok')
    if (lostSnapshot.kind === 'ok') {
      expect(lostSnapshot.value.pendingSubmissions.some(item => item.requestId === lostRequestId)).toBe(false)
    }
    lostAck.drop()
    const lostResult = await lostPrompt
    expect(lostResult.kind, summarize(lostResult)).toBe('unknown')
    if (lostResult.kind === 'unknown') expect(lostResult.requestId).toBe(lostRequestId)
    expect(promptRequestCount()).toBe(requestsBeforeLost + 1)
    expect(durableUserMessages(lost.sessionId, lostRequestId)).toBe(1)
    // bounded observation window: allow any illegal replay request to surface
    await sleep(250)
    expect(promptRequestCount(), 'a lost ACK must never be replayed').toBe(requestsBeforeLost + 1)
    expect(durableUserMessages(lost.sessionId, lostRequestId)).toBe(1)
    await client.close()
    client = undefined

    // 3. Observed acceptance before ACK loss remains the winning positive
    //    receipt with the original requestId.
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))
    const observed = await createNativeSession(scene, client, 'observed-accept')
    const observedAck = proxy.holdNext(
      facts => facts.method === 'POST' && facts.upstreamPath === '/api/session/prompt',
      { phase: 'response' },
    )
    let observedRequestId = ''
    const requestsBeforeObserved = promptRequestCount()
    const observedPrompt = observed.session.prompt({
      content: [{ type: 'text', text: `remote observed-accept ${randomUUID()}` }],
      onRequestId: requestId => { observedRequestId = requestId },
    })
    await Promise.race([
      observedAck.whenHeld,
      sleep(60_000).then(() => { throw new Error('the observed prompt ACK was not produced by the real Host') }),
    ])
    await waitFor('official onAccept observed before the ACK is lost', () => observed.session.snapshot(),
      snapshot => snapshot.kind === 'ok'
        && snapshot.value.pendingSubmissions.some(item => item.requestId === observedRequestId),
      60_000)
    await scene.waitForSessionEvent(
      observed.sessionId,
      0,
      event => event.type === 'user/message' && event.data?.source?.rpcId === observedRequestId,
      'durable user/message before observed ACK loss',
      60_000,
    )
    observedAck.drop()
    const observedResult = await observedPrompt
    expect(observedResult.kind, summarize(observedResult)).toBe('accepted')
    if (observedResult.kind === 'accepted') expect(observedResult.requestId).toBe(observedRequestId)
    expect(promptRequestCount()).toBe(requestsBeforeObserved + 1)
    expect(durableUserMessages(observed.sessionId, observedRequestId)).toBe(1)
    await client.close()
    client = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try { await client?.close() } catch { /* primary cleanup owns failure */ }
    try { await proxy?.close() } catch { /* primary cleanup owns failure */ }
    restoreEnv()
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'Remote receipt qualification and Scene cleanup both failed')
      throw cleanupError
    }
  }
})

test('Remote live interaction guard denies retired handoffs while official answers remain available', { timeout: 900_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let proxy: NativeRemoteProxy | undefined
  let client: NativeRemoteClient | undefined
  let primary: unknown
  const holds: Array<{ release(): void }> = []
  try {
    const host = await scene.startHost({ scenario: 'question' })
    proxy = await startRemoteProxyForHost(scene, host, { prefix: '/ui/' })
    const { module } = await loadInstalledNativeRemote(scene)
    const baseUrl = proxy.baseUrl
    await loginInstalledRemoteViaSupervisor(scene, baseUrl, { label: 'e2-live-login' })
    const resultRequests = () => proxy!.observations.filter(observation =>
      observation.type === 'http_request' && observation.upstreamPath === '/api/$events/result')
    const resultResponses = () => proxy!.observations.filter(observation =>
      observation.type === 'http_response' && observation.path === '/ui/api/$events/result')
    const questionSettled = (sessionId: string): boolean =>
      fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(event =>
        event.kind === 'question-settled' && event.sessionId === sessionId)
    const observeQuestion = async (
      session: NativeSession,
      sessionId: string,
    ): Promise<{ readonly ref: NativeInteractionRef; readonly questionId: string }> => {
      const pending = await session.readPendingInteractions({ waitMs: 120_000 })
      expect(pending.kind, summarize(pending)).toBe('ok')
      if (pending.kind !== 'ok') throw new Error('unreachable')
      const observed = pending.value.interactions.find(item =>
        item.ref.kind === 'question' && item.ref.sessionId === sessionId) as NativeObservedQuestion | undefined
      assert.ok(observed !== undefined, 'the real Host Question was not observed')
      return { ref: observed.ref as NativeInteractionRef, questionId: observed.questions[0]!.id }
    }

    // 1. Generation replacement under a held re-audit: the stale handle
    //    refuses the observed ref with no result POST and no Host settlement.
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl, {
      interactionMode: 'live-query',
    }))
    const first = await createNativeSession(scene, client, 'e2-stale-generation')
    const firstPrompt = await first.session.prompt({
      content: [{ type: 'text', text: 'Remote stale generation question' }],
    })
    acceptedRequestId(firstPrompt)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-request' && event.sessionId === first.sessionId,
      'E2 stale-generation Host question-request',
      120_000,
    )
    const firstObserved = await observeQuestion(first.session, first.sessionId)
    const resultCountBeforeStale = resultRequests().length
    const auditHold = proxy.holdNextIdentityResponse()
    holds.push(auditHold)
    expect(proxy.terminateMuxSockets()).toBeGreaterThan(0)
    await Promise.race([
      auditHold.whenHeld,
      sleep(60_000).then(() => { throw new Error('the replacement raw generation did not start its held identity audit') }),
    ])
    const staleAnswer = await first.session.answerQuestion(firstObserved.ref, {
      answers: [{ id: firstObserved.questionId, selected: ['Proceed'] }],
    })
    expect(staleAnswer.kind, summarize(staleAnswer)).toBe('stale')
    if (staleAnswer.kind === 'stale') expect(staleAnswer.code).toBe('NATIVE_GENERATION_STALE')
    expect(resultRequests().length, 'a stale generation answer must not post a result').toBe(resultCountBeforeStale)
    expect(resultRequests().filter(observation => observation.result?.eventId === firstObserved.ref.eventId)).toHaveLength(0)
    expect(questionSettled(first.sessionId), 'the real Host Question must remain pending after a stale refusal').toBe(false)
    auditHold.release()
    await waitFor('replacement audited generation admitted', () => client!.listWorkspaces(), result => result.kind === 'ok', 60_000)
    await client.close()
    client = undefined

    // 2. Ordinary official next/result control on a fresh public root.
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl, {
      interactionMode: 'live-query',
    }))
    const ordinary = await createNativeSession(scene, client, 'e2-ordinary')
    const ordinaryPrompt = await ordinary.session.prompt({
      content: [{ type: 'text', text: 'Remote ordinary live-query question' }],
    })
    acceptedRequestId(ordinaryPrompt)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-request' && event.sessionId === ordinary.sessionId,
      'E2 ordinary Host question-request',
      120_000,
    )
    const ordinaryObserved = await observeQuestion(ordinary.session, ordinary.sessionId)
    const resultCountBeforeOrdinary = resultRequests().length
    const ordinaryAnswer = await ordinary.session.answerQuestion(ordinaryObserved.ref, {
      answers: [{ id: ordinaryObserved.questionId, selected: ['Proceed'] }],
    })
    expect(ordinaryAnswer.kind, summarize(ordinaryAnswer)).toBe('acknowledged-unconfirmed')
    await waitFor('ordinary result POST and response', () => ({
      requests: resultRequests().slice(resultCountBeforeOrdinary),
      responses: resultResponses().slice(-1),
    }), value => value.requests.length === 1 && value.responses.length === 1
      && value.responses[0]?.responseOk === true, 60_000)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-settled' && event.sessionId === ordinary.sessionId,
      'E2 ordinary Host question-settled',
      120_000,
    )
    await scene.waitForSessionEvent(ordinary.sessionId, 0, event => event.type === 'turn/end', 'ordinary turn/end')
    await ordinary.session.close()

    // 3. The production E2 guard denial: the payload was handed to the
    //    official waterfall, then the root retired before the result fetch.
    const guarded = await createNativeSession(scene, client, 'e2-guard-denied')
    const guardedPrompt = await guarded.session.prompt({
      content: [{ type: 'text', text: 'Remote guard-denied live-query question' }],
    })
    acceptedRequestId(guardedPrompt)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-request' && event.sessionId === guarded.sessionId,
      'E2 guard-denied Host question-request',
      120_000,
    )
    const guardedObserved = await observeQuestion(guarded.session, guarded.sessionId)
    const resultCountBeforeGuarded = resultRequests().length
    const guardedAnswerPromise = guarded.session.answerQuestion(guardedObserved.ref, {
      answers: [{ id: guardedObserved.questionId, selected: ['Proceed'] }],
    })
    const closing = client.close()
    const guardedAnswer = await guardedAnswerPromise
    await closing
    client = undefined
    expect(guardedAnswer.kind, summarize(guardedAnswer)).toBe('closed')
    if (guardedAnswer.kind === 'closed') expect(guardedAnswer.code).toBe('NATIVE_CLIENT_CLOSED')
    expect(resultRequests().length, 'the guard must deny the retired handoff before any result POST').toBe(resultCountBeforeGuarded)
    expect(resultRequests().filter(observation => observation.result?.eventId === guardedObserved.ref.eventId)).toHaveLength(0)
    expect(questionSettled(guarded.sessionId), 'a guard denial must not manufacture Host success').toBe(false)

    // 4. A fresh root still observes and answers a real Host Question after the
    //    denial, proving ordinary next/control remains enabled.
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl, {
      interactionMode: 'live-query',
    }))
    const afterDenial = await createNativeSession(scene, client, 'e2-after-denial')
    const afterPrompt = await afterDenial.session.prompt({
      content: [{ type: 'text', text: 'Remote after-denial question' }],
    })
    acceptedRequestId(afterPrompt)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-request' && event.sessionId === afterDenial.sessionId,
      'E2 after-denial Host question-request',
      120_000,
    )
    const afterObserved = await observeQuestion(afterDenial.session, afterDenial.sessionId)
    const resultCountBeforeAfter = resultRequests().length
    const afterAnswer = await afterDenial.session.answerQuestion(afterObserved.ref, {
      answers: [{ id: afterObserved.questionId, selected: ['Proceed'] }],
    })
    expect(afterAnswer.kind, summarize(afterAnswer)).toBe('acknowledged-unconfirmed')
    await waitFor('after-denial result POST and response', () => ({
      requests: resultRequests().slice(resultCountBeforeAfter),
      responses: resultResponses().slice(-1),
    }), value => value.requests.length === 1 && value.responses.length === 1
      && value.responses[0]?.responseOk === true, 60_000)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-settled' && event.sessionId === afterDenial.sessionId,
      'E2 after-denial Host question-settled',
      120_000,
    )
    await scene.waitForSessionEvent(afterDenial.sessionId, 0, event => event.type === 'turn/end', 'after-denial turn/end')
    expect(questionSettled(first.sessionId), 'the stale-generation Host Question settled later').toBe(false)
    expect(questionSettled(guarded.sessionId), 'the guard-denied Host Question settled later').toBe(false)
    await afterDenial.session.close()
    await client.close()
    client = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const hold of holds) {
      try { hold.release() } catch { /* ignored */ }
    }
    try { await client?.close() } catch { /* primary cleanup owns failure */ }
    try { await proxy?.close() } catch { /* primary cleanup owns failure */ }
    restoreEnv()
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'Remote E2 qualification and Scene cleanup both failed')
      throw cleanupError
    }
  }
})
