/**
 * Split-process business anchor: the installed stable ACP v1 entry.
 *
 * One real packed Host, its Host-owned local endpoint and the official
 * `@agentclientprotocol/sdk` consumer. The raw leg drives the real stable v1
 * JSON-RPC envelope; the typed legs exercise the standard attach/prompt/close
 * lifecycle, capability advertisement and the session-scoped error classes.
 * The controlled provider model and the run-owned workspaces are the only
 * stand-ins; every wire frame, durable event and Host identity is real.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk'
import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type AcpCarrier,
  type QualificationClientHandle,
  type SessionEvent,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { SplitAcpViewClient, type SplitAcpViewClientOptions } from '../../../support/split-acp-view-client.ts'
import { makeProjectRoot } from '../../../support/split-process-skills-ui.ts'

type WorkEvent = Record<string, any>

interface AcpFailure {
  readonly code?: number
  readonly data?: Record<string, any>
  readonly message?: string
}

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  waitForC1WorkEvent(
    root: string,
    predicate: (event: WorkEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<WorkEvent>
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function eventData(event: SessionEvent | undefined): Record<string, any> {
  return event?.data ?? {}
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part: Record<string, any>) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: Record<string, any>) => String(part.text))
    .join('')
}

function userText(event: SessionEvent | undefined): string {
  return contentText(eventData(event).content)
}

async function waitFor<T>(
  label: string,
  read: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 120_000,
): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (predicate(value)) return value
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: condition not met within ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

async function enableAcp(scene: SplitProcessScene): Promise<QualificationClientHandle> {
  const peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
  expect(await scene.acpAccess(peer), 'the runtime ACP listener starts disabled')
    .toMatchObject({ ok: true, status: 'disabled' })
  expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled')
    .toMatchObject({ ok: true, status: 'enabled' })
  return peer
}

interface OpenedView {
  readonly carrier: AcpCarrier
  readonly view: SplitAcpViewClient
  readonly initialized: Record<string, any>
}

async function openView(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  label: string,
  clientCapabilities: Record<string, unknown> = {},
  options: SplitAcpViewClientOptions = {},
): Promise<OpenedView> {
  const carrier = await scene.openAcpRaw(host)
  const view = new SplitAcpViewClient(carrier, options)
  try {
    const initialized = await view.initialize(clientCapabilities)
    expect(initialized.protocolVersion, `${label}: ACP v1`).toBe(1)
    return { carrier, view, initialized }
  } catch (error) {
    const cleanup: Error[] = []
    try { await view.close() } catch (failure) { cleanup.push(asError(failure)) }
    try { await carrier.close() } catch (failure) { cleanup.push(asError(failure)) }
    if (cleanup.length > 0) throw new AggregateError([error, ...cleanup], `${label}: ACP initialization and cleanup failed`)
    throw error
  }
}

async function expectAcpFailure(
  request: Promise<unknown>,
  expected: { readonly rpcCode: number; readonly dataCode: string },
  label: string,
): Promise<AcpFailure> {
  try {
    await request
  } catch (error) {
    const failure = error as AcpFailure
    expect(failure.code, `${label}: JSON-RPC numeric code`).toBe(expected.rpcCode)
    expect(failure.data?.code, `${label}: stable data.code`).toBe(expected.dataCode)
    return failure
  }
  throw new Error(`${label}: the request unexpectedly succeeded`)
}

/**
 * Join one prompt's durable user message to its exact claiming turn and
 * terminal, rather than accepting any later `turn/end` in the suffix.
 */
async function waitForPromptTurn(
  scene: SplitProcessScene,
  sessionId: string,
  start: number,
  promptText: string,
  label: string,
): Promise<{ readonly turn: number; readonly end: SessionEvent }> {
  const user = await scene.waitForSessionEvent(sessionId, start,
    event => event.type === 'user/message' && userText(event) === promptText, `${label}: durable user/message`)
  const events = scene.sessionEvents(sessionId) ?? []
  const userIndex = events.findIndex(event => event.type === 'user/message' && eventData(event).id === eventData(user).id)
  expect(userIndex, `${label}: the durable user message belongs to this cut`).toBeGreaterThanOrEqual(start)
  const turnStart = events.slice(start, userIndex).findLast(event => event.type === 'turn/start')
  const turn = Number(eventData(turnStart).turn)
  expect(Number.isInteger(turn) && turn > 0, `${label}: the claiming turn is a real identity`).toBe(true)
  const end = await scene.waitForSessionEvent(sessionId, start,
    event => event.type === 'turn/end' && eventData(event).turn === turn, `${label}: exact turn/end`)
  return { turn, end }
}

function readProof(path: string): WorkEvent[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line) as WorkEvent]
    } catch {
      return []
    }
  })
}

/** One real B1 control probe; it names the exact live Agent/Session facts. */
async function control(
  host: SplitProcessHostHandle,
  action: string,
  fields: Record<string, unknown> = {},
): Promise<WorkEvent> {
  const root = host.workloadRoot
  if (typeof root !== 'string' || root === '') throw new Error('the B1 Host exposes no workload root')
  const controlPath = join(root, 'b1-control.json')
  const actionId = `stable-v1-${randomUUID()}`
  const temporary = `${controlPath}.tmp-${actionId}`
  writeFileSync(temporary, JSON.stringify({ actionId, action, ...fields }), { mode: 0o600 })
  renameSync(temporary, controlPath)
  return await fixtureHelpers.waitForC1WorkEvent(
    root,
    event => event.kind === 'b1-fact' && event.actionId === actionId,
    `the acceptance control ${action}`,
    180_000,
  )
}

interface ProbeFacts {
  readonly ok: boolean
  readonly sessionId: string
  readonly agentId: string
  readonly hostPid: number
  readonly toolNames: string[]
  readonly agentCount: number
  readonly sessionCount: number
}

function probeFacts(result: WorkEvent, target: string, label: string): ProbeFacts {
  expect(result.ok, `${label}: the control probe succeeded`).toBe(true)
  expect(result.sessionId, `${label}: the probe names the exact Session`).toBe(target)
  expect(result.agentId, `${label}: the probe resolves the exact live Agent`).toBe(target)
  expect(Number.isInteger(result.hostPid) && result.hostPid > 0, `${label}: the probe names the real Host pid`).toBe(true)
  expect(Array.isArray(result.toolNames), `${label}: the probe carries the real tool list`).toBe(true)
  expect(Number.isInteger(result.agentCount) && result.agentCount >= 0, `${label}: real Agent count`).toBe(true)
  expect(Number.isInteger(result.sessionCount) && result.sessionCount >= 0, `${label}: real Session count`).toBe(true)
  return {
    ok: true,
    sessionId: result.sessionId,
    agentId: result.agentId,
    hostPid: result.hostPid,
    toolNames: result.toolNames,
    agentCount: result.agentCount,
    sessionCount: result.sessionCount,
  }
}

function hostIdentity(status: Record<string, any>): { readonly hostPid: number; readonly instanceId: string; readonly scopeId: string } {
  const localHost = status.localHost
  if (localHost === null || typeof localHost !== 'object') throw new Error('the Host status carries no live localHost identity')
  const hostPid = Number(localHost.hostPid)
  const instanceId = typeof localHost.instanceId === 'string' ? localHost.instanceId : ''
  const scopeId = typeof localHost.scopeId === 'string' ? localHost.scopeId : ''
  if (!Number.isInteger(hostPid) || hostPid <= 0) {
    throw new Error(`the Host status carries no real hostPid: ${JSON.stringify(localHost)}`)
  }
  if (instanceId === '' || scopeId === '') {
    throw new Error(`the Host status carries no real instanceId/scopeId: ${JSON.stringify(localHost)}`)
  }
  return { hostPid, instanceId, scopeId }
}

test('the installed ACP v1 listener negotiates stable capabilities and keeps its session views exact', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  const views: SplitAcpViewClient[] = []
  const carriers: AcpCarrier[] = []
  let primaryError: unknown
  const cleanupErrors: Error[] = []
  try {
    host = await scene.startHost({ scenario: 'acp-scoped-mcp-b1' })
    expect(host.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    const workRoot = host.workloadRoot
    expect(workRoot, 'the B1 Host exposes its workload root').toBeTypeOf('string')
    const statusBefore = await scene.hostStatus(host)
    const identityBefore = hostIdentity(statusBefore)
    peer = await enableAcp(scene)

    const workspace = makeProjectRoot(join(scene.workDir, 'stable-v1-workspace'))
    const otherWorkspace = makeProjectRoot(join(scene.workDir, 'stable-v1-other-workspace'))

    // ── Raw stable v1 envelope: negotiation, duplicate initialize, unknown
    //    methods and the actual server-side errors by matched request id.
    const rawCarrier = await scene.openAcpRaw(host)
    carriers.push(rawCarrier)
    const raw = acp.ndJsonStream(rawCarrier.writable, rawCarrier.readable)
    const rawWriter = raw.writable.getWriter()
    const rawReader = raw.readable.getReader()
    const readRaw = async (label: string, timeoutMs = 60_000): Promise<Record<string, any>> => {
      let timer: NodeJS.Timeout | undefined
      try {
        const result = await Promise.race([
          rawReader.read(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => { reject(new Error(`${label}: no raw response within ${String(timeoutMs)}ms`)) }, timeoutMs)
          }),
        ])
        if (result.done === true) throw new Error(`${label}: the raw stream ended before a response`)
        return result.value as Record<string, any>
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
    const rawRequest = async (id: number, method: string, params: Record<string, unknown>): Promise<Record<string, any>> => {
      await rawWriter.write({ jsonrpc: '2.0', id, method, params })
      for (;;) {
        const message = await readRaw(`${method} response ${String(id)}`)
        if (message?.id === id) return message
        // A legitimate notification may precede a response; a response for a
        // different id never may.
        expect(message?.id, `${method}: no response for another id`).toBeUndefined()
      }
    }

    const preInit = await rawRequest(1, 'session/list', {})
    expect(preInit.error?.code, 'a Session method before initialize is the SDK invalid-request gate').toBe(-32600)
    expect(preInit.error?.data?.code, 'the pre-handshake gate carries no product diagnostic').toBeUndefined()

    const rawInit = await rawRequest(2, 'initialize', { protocolVersion: 65_535, clientCapabilities: {} })
    expect(rawInit.error, 'a future protocolVersion is negotiated down').toBeUndefined()
    expect(rawInit.result?.protocolVersion, 'the listener answers stable v1').toBe(1)
    expect(rawInit.result?.agentInfo, 'the agent identity is the installed product').toMatchObject({
      name: 'dsh-pi-tui',
      title: 'dsh-pi-tui',
      version: scene.scope.bundleVersion,
    })
    const duplicate = await rawRequest(3, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
    expect(duplicate.error?.code, 'a second initialize on the same connection is refused').toBe(-32043)
    expect(duplicate.error?.data?.code).toBe('LOCAL_ACP_ALREADY_INITIALIZED')
    const unsupportedDelete = await rawRequest(4, 'session/delete', { sessionId: 'stable-v1-unknown-session' })
    expect(unsupportedDelete.error?.code, 'session/delete is not a registered method').toBe(-32601)
    const unknownMethod = await rawRequest(5, '_/stable-v1-unknown-method', {})
    expect(unknownMethod.error?.code, 'an unknown method is method-not-found').toBe(-32601)
    rawReader.releaseLock()
    await rawCarrier.close()
    const rawTerminal = await rawCarrier.waitTerminal(30_000)
    expect(rawTerminal.kind, 'the owned raw carrier reached its socket terminal').toBe('socket-close')

    // ── Standard typed v1: the advertised capabilities and the frozen
    //    per-connection feature set.
    const main = await openView(scene, host, 'stable-v1-main')
    views.push(main.view)
    carriers.push(main.carrier)
    const mainInit = main.initialized
    const caps = mainInit.agentCapabilities ?? {}
    expect(mainInit.authMethods, 'the listener advertises no authentication method').toEqual([])
    expect(caps.loadSession, 'the authorized canonical read seam advertises loadSession').toBe(true)
    expect(caps.sessionCapabilities?.resume, 'resume is advertised').toBeDefined()
    expect(caps.sessionCapabilities?.close, 'close is advertised').toBeDefined()
    expect(caps.sessionCapabilities?.list, 'the authorized roster is advertised').toBeDefined()
    expect(caps.sessionCapabilities?.systemPrompt, 'append-only systemPrompt is advertised').toBeDefined()
    expect(caps.sessionCapabilities?.systemPrompt?.mode?.override, 'override is never advertised').toBeUndefined()
    for (const absent of ['delete', 'fork', 'additionalDirectories', 'options']) {
      expect(caps.sessionCapabilities?.[absent], `${absent} is never advertised`).toBeUndefined()
    }
    expect(caps.promptCapabilities?.audio, 'audio prompt input stays unsupported').toBe(false)
    expect(caps.promptCapabilities?.embeddedContext, 'the real Host composes embedded resources').toBe(true)
    expect(typeof caps.promptCapabilities?.image, 'image prompt capability is an explicit boolean').toBe('boolean')
    expect(caps.mcpCapabilities, 'the real Host advertises Streamable HTTP and not SSE').toMatchObject({
      http: true,
      sse: false,
    })
    expect(caps.mcpCapabilities?.acp, 'the experimental ACP MCP transport is not advertised').not.toBe(true)
    expect(caps.fs, 'no client filesystem Agent capability is exposed').toBeUndefined()
    expect(caps.terminal, 'no client terminal Agent capability is exposed').toBeUndefined()

    // A client that declares fs/terminal/auth capabilities changes no Agent
    // capability and receives no reverse request during its own operation.
    const observed: Record<string, any>[] = []
    const extra = await openView(scene, host, 'stable-v1-extra', {
      auth: { terminal: true },
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
    }, {
      observeIncoming: message => observed.push(message),
    })
    views.push(extra.view)
    carriers.push(extra.carrier)
    const extraCaps = extra.initialized.agentCapabilities ?? {}
    const semantic = (value: Record<string, any>, authMethods: unknown) => ({
      loadSession: value.loadSession,
      authMethods,
      sessionCapabilities: value.sessionCapabilities,
      promptCapabilities: value.promptCapabilities,
      mcpCapabilities: value.mcpCapabilities,
      fs: value.fs,
      terminal: value.terminal,
    })
    expect(semantic(extraCaps, extra.initialized.authMethods),
      'client-declared fs/terminal/auth claims change no Agent capability')
      .toEqual(semantic(caps, mainInit.authMethods))
    const extraCreated = await extra.view.request(acp.methods.agent.session.new, {
      cwd: otherWorkspace,
      mcpServers: [],
    })
    const extraSession = String(extraCreated.sessionId ?? '')
    expect(extraSession.length, 'the capability client creates a real Session').toBeGreaterThan(0)
    const reverseWindow = observed.length
    const extraPrompt = await extra.view.request(acp.methods.agent.session.prompt, {
      sessionId: extraSession,
      prompt: [{ type: 'text', text: 'stable-v1-client-capabilities' }],
    })
    expect(extraPrompt.stopReason, 'the capability client completes an ordinary turn').toBe('end_turn')
    const reverse = observed.slice(reverseWindow)
      .filter(message => typeof message?.method === 'string'
        && (message.method.startsWith('fs/') || message.method.startsWith('terminal/') || message.method.startsWith('auth/')))
    expect(reverse, 'the declared client capabilities created no reverse request or client tool authority').toEqual([])
    expect(await extra.view.request(acp.methods.agent.session.close, { sessionId: extraSession }),
      'the capability Session detaches').toEqual({})
    await extra.view.close()
    await extra.carrier.close()

    // ── The owned turn is bound to the exact Session; a foreign connection
    //    cannot steer it, and an unknown Session keeps the standard classes.
    const created = await main.view.request(acp.methods.agent.session.new, {
      cwd: workspace,
      mcpServers: [],
    })
    const sessionMain = String(created.sessionId ?? '')
    expect(sessionMain.length, 'the main connection creates a real root Session').toBeGreaterThan(0)
    const header = await scene.waitForHostSessionHeader(sessionMain, 'the main Session header')
    expect((header as Record<string, any>).cwd, 'the durable Session keeps its workspace cwd').toBe(workspace)
    const before = scene.sessionEvents(sessionMain)?.length ?? 0
    const promptText = `stable-v1-owned-turn ${randomUUID().slice(0, 8)}`
    const prompt = await main.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionMain,
      prompt: [{ type: 'text', text: promptText }],
    })
    expect(prompt.stopReason, 'the owned turn answers a real stop reason').toBe('end_turn')
    await waitForPromptTurn(scene, sessionMain, before, promptText, 'owned Session turn')
    const turnEvents = (scene.sessionEvents(sessionMain) ?? []).slice(before)
    expect(turnEvents.some(event => event.type === 'assistant/message'), 'the owned turn committed a real answer').toBe(true)
    await waitFor('the typed updates of the owned turn',
      () => main.view.updates(sessionMain).map(entry => entry.update),
      updates => updates.some(update => update.sessionUpdate === 'agent_message_chunk'),
      120_000)
    expect(main.view.updates().every(entry => entry.sessionId === sessionMain),
      'every typed update belongs to the exact owned Session').toBe(true)

    const other = await openView(scene, host, 'stable-v1-other')
    views.push(other.view)
    carriers.push(other.carrier)
    const beforeForeign = scene.sessionEvents(sessionMain)?.length ?? 0
    const foreign = await expectAcpFailure(
      other.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionMain,
        prompt: [{ type: 'text', text: 'stable-v1-foreign-prompt' }],
      }),
      { rpcCode: -32002, dataCode: 'LOCAL_ACP_VIEW_NOT_OWNED' },
      'foreign prompt',
    )
    expect(foreign.data?.sessionId, 'the foreign refusal names the requested Session').toBe(sessionMain)
    expect((scene.sessionEvents(sessionMain) ?? []).slice(beforeForeign)
      .some(event => event.type === 'user/message' || event.type === 'assistant/message'),
    'a foreign prompt writes no Session content').toBe(false)
    expect(await other.view.request(acp.methods.agent.session.close, { sessionId: sessionMain }),
      'a foreign close is the standard empty no-op').toEqual({})
    const survivorText = `stable-v1-active-survivor ${randomUUID().slice(0, 8)}`
    const survivorBefore = scene.sessionEvents(sessionMain)?.length ?? 0
    const survivor = await main.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionMain,
      prompt: [{ type: 'text', text: survivorText }],
    })
    expect(survivor.stopReason, 'the foreign close does not detach the active View').toBe('end_turn')
    await waitForPromptTurn(scene, sessionMain, survivorBefore, survivorText, 'active View survivor turn')

    for (const method of [acp.methods.agent.session.resume, acp.methods.agent.session.load]) {
      const failure = await expectAcpFailure(
        other.view.request(method, { sessionId: 'stable-v1-unknown-session', cwd: otherWorkspace, mcpServers: [] }),
        { rpcCode: -32002, dataCode: 'LOCAL_ACP_VIEW_SESSION_NOT_FOUND' },
        `unknown ${method}`,
      )
      expect(failure.data?.sessionId, `${method}: the requested id is preserved`).toBe('stable-v1-unknown-session')
    }
    const emptyId = await expectAcpFailure(
      main.view.request(acp.methods.agent.session.prompt, { sessionId: '', prompt: [{ type: 'text', text: 'x' }] }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_VIEW_INVALID_REQUEST' },
      'empty session id',
    )
    expect(emptyId.data?.sessionId, 'an empty id is malformed, never not-found').toBeUndefined()
    expect(await other.view.request(acp.methods.agent.session.close, { sessionId: 'stable-v1-unknown-session' }),
      'an unknown close is the standard empty no-op').toEqual({})
    await other.view.notify(acp.methods.agent.session.cancel, { sessionId: 'stable-v1-unknown-session' })
    // The later same-carrier response proves the cancel notification was
    // dispatched but answered nothing.
    const cancelBarrier = await other.view.request(acp.methods.agent.session.list, {})
    expect(Array.isArray(cancelBarrier.sessions), 'the roster barrier answers after the no-op cancel').toBe(true)

    // A real invalid mode and an unsupported audio prompt are refused before
    // any Host write.
    const modeMark = scene.sessionEvents(sessionMain)?.length ?? 0
    const invalidMode = await expectAcpFailure(
      main.view.request(acp.methods.agent.session.setMode, { sessionId: sessionMain, modeId: 'stable-v1-invalid-mode' }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_CONFIG_INVALID_OPTION' },
      'invalid mode',
    )
    expect(invalidMode.message ?? invalidMode.data?.text, 'the invalid-mode refusal carries a real message')
      .toBeTruthy()
    expect((scene.sessionEvents(sessionMain) ?? []).slice(modeMark)
      .some(event => event.type === 'plan/mode'), 'the invalid mode appends no plan/mode fact').toBe(false)
    const beforeAudio = scene.sessionEvents(sessionMain)?.length ?? 0
    await expectAcpFailure(
      main.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionMain,
        prompt: [{ type: 'audio', mimeType: 'audio/wav', data: 'AAAA' }],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_PROMPT_INVALID_CONTENT' },
      'unsupported audio prompt',
    )
    expect((scene.sessionEvents(sessionMain) ?? []).slice(beforeAudio)
      .some(event => event.type === 'user/message' || event.type === 'assistant/message'),
    'a refused audio prompt writes no Host message').toBe(false)

    // ── Close is exact and idempotent; the same connection still admits a new
    //    Session afterwards.
    expect(await main.view.request(acp.methods.agent.session.close, { sessionId: sessionMain }),
      'the owned Session detaches').toEqual({})
    expect(await main.view.request(acp.methods.agent.session.close, { sessionId: sessionMain }),
      'a repeated close is idempotent').toEqual({})
    const closedPrompt = await expectAcpFailure(
      main.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionMain,
        prompt: [{ type: 'text', text: 'stable-v1-after-close' }],
      }),
      { rpcCode: -32002, dataCode: 'LOCAL_ACP_VIEW_NOT_OWNED' },
      'prompt after close',
    )
    expect(closedPrompt.data?.sessionId, 'the closed-Session prompt names the requested id').toBe(sessionMain)
    const reopened = await main.view.request(acp.methods.agent.session.new, {
      cwd: workspace,
      mcpServers: [],
    })
    const reopenedSession = String(reopened.sessionId ?? '')
    expect(reopenedSession.length, 'the same connection creates a new root Session').toBeGreaterThan(0)
    expect(reopenedSession).not.toBe(sessionMain)
    const reopenedPrompt = await main.view.request(acp.methods.agent.session.prompt, {
      sessionId: reopenedSession,
      prompt: [{ type: 'text', text: 'stable-v1-reopened-turn' }],
    })
    expect(reopenedPrompt.stopReason, 'the same connection still serves an ordinary turn').toBe('end_turn')
    expect(await main.view.request(acp.methods.agent.session.close, { sessionId: reopenedSession }),
      'the reopened Session detaches').toEqual({})

    // ── The session-lifecycle append refusals keep their own invalid-params
    //    class without creating a Session, Agent, MCP child or durable write.
    const targetBefore = probeFacts(await control(host, 'probe', { sessionId: sessionMain }), sessionMain, 'append refusals before')
    const sessionIdsBefore = new Set(await scene.sessionIds())
    const logCountBefore = scene.hostSessionLogCount()
    const durableBefore = JSON.stringify(scene.sessionEvents(sessionMain) ?? [])
    const refusalProof = join(workRoot!, 'stable-v1-refusal-mcp.jsonl')
    const refusalDeclaration = {
      name: 'stable-v1-refusal',
      command: process.execPath,
      args: [host.scopedMcpServerPath],
      env: [
        { name: 'B0_FIXTURE_PROOF', value: refusalProof },
        { name: 'B0_SERVER_TAG', value: 'stable-v1-refusal' },
        { name: 'B0_RUN_NONCE', value: `stable-v1-refusal-${randomUUID().slice(0, 8)}` },
      ],
    }
    const refusalUpdateCut = other.view.updates(sessionMain).length
    const refusals = [
      ['new override mode', acp.methods.agent.session.new, {
        cwd: otherWorkspace,
        mcpServers: [refusalDeclaration],
        systemPrompt: { mode: 'override', content: [{ type: 'text', text: 'stable-v1-override' }] },
      }],
      ['resume empty append', acp.methods.agent.session.resume, {
        sessionId: sessionMain,
        cwd: otherWorkspace,
        mcpServers: [],
        systemPrompt: { mode: 'append', content: [] },
      }],
      ['load unsupported non-text append', acp.methods.agent.session.load, {
        sessionId: sessionMain,
        cwd: otherWorkspace,
        mcpServers: [],
        systemPrompt: { mode: 'append', content: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }] },
      }],
    ] as const
    for (const [label, method, params] of refusals) {
      const failure = await expectAcpFailure(
        other.view.request(method, params as unknown as Record<string, unknown>),
        { rpcCode: -32602, dataCode: 'LOCAL_ACP_VIEW_INVALID_REQUEST' },
        label,
      )
      expect(failure.data?.sessionId === undefined || typeof failure.data.sessionId === 'string',
        `${label}: any Session id in the refusal is a real wire value`).toBe(true)
    }
    expect(other.view.updates(sessionMain).slice(refusalUpdateCut)
      .filter(entry => ['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk',
        'tool_call', 'tool_call_update', 'session_message', 'compaction_update']
        .includes(String(entry.update.sessionUpdate))),
    'the refused lifecycle entries deliver no historical replay on the foreign connection').toEqual([])
    const targetAfter = probeFacts(await control(host, 'probe', { sessionId: sessionMain }), sessionMain, 'append refusals after')
    expect(targetAfter.hostPid, 'the refused appends never replace the Host').toBe(targetBefore.hostPid)
    expect(targetAfter.agentId, 'the refused appends keep the exact live Agent').toBe(targetBefore.agentId)
    expect(targetAfter.sessionId).toBe(targetBefore.sessionId)
    expect(targetAfter.toolNames, 'the refused appends change no Agent tool roster').toEqual(targetBefore.toolNames)
    expect(targetAfter.agentCount, 'the refused appends create no Agent').toBe(targetBefore.agentCount)
    expect(targetAfter.sessionCount, 'the refused appends create no Session').toBe(targetBefore.sessionCount)
    const sessionIdsAfter = await scene.sessionIds()
    expect(new Set(sessionIdsAfter), 'the refused appends create no new durable Session').toEqual(sessionIdsBefore)
    expect(scene.hostSessionLogCount(), 'the refused appends add no Session log').toBe(logCountBefore)
    expect(JSON.stringify(scene.sessionEvents(sessionMain) ?? []), 'the refused appends alter no durable record').toBe(durableBefore)
    expect(readProof(refusalProof), 'the refused append with a real scoped MCP declaration starts no MCP child').toEqual([])

    // The refused lifecycle entries leave no residual claim on the foreign
    // connection: the ALREADY-OPEN main connection must acquire the exact
    // Session, prompt and close.
    const legal = await main.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionMain,
      cwd: otherWorkspace,
      mcpServers: [],
    })
    expect(legal !== null && typeof legal === 'object', 'a legal resume still settles').toBe(true)
    const legalBefore = scene.sessionEvents(sessionMain)?.length ?? 0
    const legalPrompt = await main.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionMain,
      prompt: [{ type: 'text', text: 'stable-v1-legal-attach-prompt' }],
    })
    expect(legalPrompt.stopReason, 'the legal attach serves an ordinary turn').toBe('end_turn')
    await waitForPromptTurn(scene, sessionMain, legalBefore, 'stable-v1-legal-attach-prompt', 'legal attach turn')
    expect(await main.view.request(acp.methods.agent.session.close, { sessionId: sessionMain }),
      'the legal attach detaches').toEqual({})

    // ── The Host identity and its real consumer session survive every refusal.
    expect(hostIdentity(await scene.hostStatus(host)), 'the same Host instance served the whole case').toEqual(identityBefore)
    await other.view.close()
    await other.carrier.close()
    await main.view.close()
    await main.carrier.close()
  } catch (error) {
    primaryError = error
  } finally {
    for (const view of views) {
      try { await view.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const carrier of carriers) {
      try { await carrier.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    try { await scene.dispose() } catch (error) { cleanupErrors.push(asError(error)) }
  }
  if (cleanupErrors.length === 0) {
    if (primaryError !== undefined) throw primaryError
    return
  }
  throw new AggregateError(
    primaryError === undefined ? cleanupErrors : [primaryError, ...cleanupErrors],
    primaryError === undefined ? 'ACP v1 conformance case cleanup failed' : 'ACP v1 conformance case and cleanup failed',
  )
})
