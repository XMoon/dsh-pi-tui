/**
 * Split-process business anchor: real ACP scoped Streamable HTTP MCP.
 *
 * One real packed Host, real TUI and ACP clients, the production ACP v1 View
 * and the real loopback Streamable HTTP fixture. This file proves the HTTP-only
 * admission/retirement and the mixed stdio+HTTP rollback/failure classes that
 * the parser or direct owner tests cannot reach. The controlled provider model,
 * the run-owned loopback fixture and the installed stdio fixture are the only
 * stand-ins; every request, stream, durable event and child terminal is real.
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk'
import { expect, test } from 'vitest'

import { readKernelProcess, sameKernelProcess, type KernelProcessIdentity } from '../../../../src/runtime/native-process/identity.ts'
import {
  createSplitProcessScene,
  type AcpCarrier,
  type QualificationClientHandle,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { SplitAcpViewClient } from '../../../support/split-acp-view-client.ts'
import { makeProjectRoot, waitForFrame } from '../../../support/split-process-skills-ui.ts'

type WorkEvent = Record<string, any>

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

interface HttpFixture {
  readonly tag: string
  readonly origin: string
  readonly port: number
  readonly url: string
  readonly failListUrl: string
  readonly failCallUrl: string
  readonly holdStartupUrl: string
  readonly events: readonly Record<string, any>[]
  readonly requests: readonly Record<string, any>[]
  readonly sse: ReadonlyArray<{ id: number; path: string; openedAt: number; closedAt?: number }>
  waitForEvent(predicate: (event: Record<string, any>) => boolean, label: string, timeoutMs?: number): Promise<Record<string, any>>
  releaseHold(): void
  resetHold(): void
  close(): Promise<void>
}

const { startScopedMcpHttpServer } = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'fixtures', 'scoped-mcp-http-server.mjs')).href
) as {
  startScopedMcpHttpServer(options?: {
    tag?: string
    expectedHeaders?: Record<string, string>
  }): Promise<HttpFixture>
}

const ECHO_TOOL = 'mcp__b1scope__echo'
const HOLD_TOOL = 'mcp__b1scope__hold'
const FAIL_TOOL = 'mcp__b1scope__fail'
const SCOPED_TOOLS = [ECHO_TOOL, HOLD_TOOL, FAIL_TOOL] as const

interface AcpFailure {
  readonly code?: number
  readonly data?: Record<string, any>
  readonly message?: string
}

interface Tracked<T> {
  readonly pending: Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }>
  settled(): boolean
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function track<T>(promise: Promise<T>): Tracked<T> {
  let settled = false
  const pending = promise.then(
    value => { settled = true; return { ok: true as const, value } },
    error => { settled = true; return { ok: false as const, error } },
  )
  return { pending, settled: () => settled }
}

function digest16(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function eventData(event: SessionEvent | undefined): Record<string, any> {
  return event?.data ?? {}
}

function toolResultText(event: SessionEvent | undefined): string {
  const content = eventData(event).message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part: Record<string, any>) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: Record<string, any>) => String(part.text))
    .join('')
}

function toolCallIdOf(event: SessionEvent | undefined): string {
  return String(eventData(event).callId ?? '')
}

function toolResultCallIdOf(event: SessionEvent | undefined): string {
  return String(eventData(event).message?.toolCallId ?? '')
}

function toolResultCode(event: SessionEvent | undefined): unknown {
  return eventData(event).error?.code
}

function findToolCall(events: readonly SessionEvent[], name: string): SessionEvent | undefined {
  return events.find(event => event.type === 'tool/call' && eventData(event).name === name)
}

function findToolResult(events: readonly SessionEvent[], callId: string): SessionEvent | undefined {
  return events.find(event => event.type === 'tool/result' && toolResultCallIdOf(event) === callId)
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

function proofOfTag(proofPath: string, kind: string, tag: string): WorkEvent[] {
  return readProof(proofPath).filter(line => line.kind === kind && line.tag === tag)
}

async function waitForProof(
  proofPath: string,
  predicate: (line: WorkEvent) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<WorkEvent> {
  const started = Date.now()
  for (;;) {
    const match = readProof(proofPath).find(predicate)
    if (match !== undefined) return match
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching stdio fixture proof within ${String(timeoutMs)}ms`)
    }
    await sleep(25)
  }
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

function clientDirectories(scene: SplitProcessScene, label: string): { readonly home: string; readonly cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  makeProjectRoot(cwd)
  makeProjectRoot(home)
  return { home, cwd }
}


function stdioDeclaration(
  host: SplitProcessHostHandle,
  options: {
    readonly tag: string
    readonly proof: string
    readonly nonce: string
    readonly name?: string
    readonly extraEnv?: ReadonlyArray<{ readonly name: string; readonly value: string }>
  },
): Record<string, unknown> {
  const serverPath = host.scopedMcpServerPath
  if (typeof serverPath !== 'string' || serverPath === '') {
    throw new Error('the B1 Host exposes no real scoped MCP stdio server path')
  }
  return {
    name: options.name ?? 'b1scope',
    command: process.execPath,
    args: [serverPath],
    env: [
      { name: 'B0_FIXTURE_PROOF', value: options.proof },
      { name: 'B0_SERVER_TAG', value: options.tag },
      { name: 'B0_RUN_NONCE', value: options.nonce },
      ...(options.extraEnv ?? []),
    ],
  }
}

interface HttpHeaderValues {
  readonly authorization: string
  readonly apiKey: string
}

function httpHeaderValues(): HttpHeaderValues {
  const nonce = randomUUID().slice(0, 12)
  return { authorization: `Bearer d-http-${nonce}`, apiKey: `d-http-key-${nonce}` }
}

function httpDeclaration(name: string, url: string, headers: HttpHeaderValues): Record<string, unknown> {
  return {
    name,
    type: 'http',
    url,
    headers: [
      { name: 'Authorization', value: headers.authorization },
      { name: 'X-API-Key', value: headers.apiKey },
    ],
  }
}

async function startHttpFixture(tag: string, headers: HttpHeaderValues): Promise<HttpFixture> {
  return await startScopedMcpHttpServer({
    tag,
    expectedHeaders: {
      Authorization: headers.authorization,
      'X-API-Key': headers.apiKey,
    },
  })
}

function headerMatches(request: Record<string, any>): boolean {
  return request.headerMatches?.Authorization === true && request.headerMatches?.['X-API-Key'] === true
}

async function enableAcp(scene: SplitProcessScene): Promise<QualificationClientHandle> {
  const peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
  expect(await scene.acpAccess(peer), 'the runtime ACP listener starts disabled').toMatchObject({ ok: true, status: 'disabled' })
  expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled').toMatchObject({ ok: true, status: 'enabled' })
  return peer
}

async function openView(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  label: string,
): Promise<{ readonly carrier: AcpCarrier; readonly view: SplitAcpViewClient; readonly initialized: Record<string, any> }> {
  const carrier = await scene.openAcpRaw(host)
  const view = new SplitAcpViewClient(carrier, { name: label })
  try {
    const initialized = await view.initialize({})
    expect(initialized.protocolVersion, `${label}: ACP v1`).toBe(1)
    return { carrier, view, initialized }
  } catch (error) {
    const cleanup: Error[] = []
    try { await view.close() } catch (failure) { cleanup.push(failure as Error) }
    try { await carrier.close() } catch (failure) { cleanup.push(failure as Error) }
    if (cleanup.length > 0) throw new AggregateError([error, ...cleanup], `${label}: ACP initialization and cleanup failed`)
    throw error
  }
}

async function attachWhenAttachable(
  view: SplitAcpViewClient,
  method: string,
  params: Record<string, unknown>,
  label: string,
  timeoutMs = 30_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    try {
      return await view.request(method, params)
    } catch (error) {
      const failure = error as AcpFailure
      if (failure.data?.code !== 'LOCAL_ACP_VIEW_ALREADY_ATTACHED') throw error
      if (Date.now() - started >= timeoutMs) throw error
      await sleep(50)
    }
  }
}

function expectFailureObject(
  error: unknown,
  expected: { readonly rpcCode: number; readonly dataCode: string },
  label: string,
): AcpFailure {
  const failure = error as AcpFailure
  expect(failure.code, `${label}: JSON-RPC numeric code`).toBe(expected.rpcCode)
  expect(failure.data?.code, `${label}: stable data.code`).toBe(expected.dataCode)
  return failure
}

async function expectAcpFailure(
  request: Promise<unknown>,
  expected: { readonly rpcCode: number; readonly dataCode: string },
  label: string,
): Promise<AcpFailure> {
  try {
    await request
  } catch (error) {
    return expectFailureObject(error, expected, label)
  }
  throw new Error(`${label}: the request unexpectedly succeeded`)
}

async function control(
  host: SplitProcessHostHandle,
  action: string,
  fields: Record<string, unknown> = {},
): Promise<WorkEvent> {
  const root = host.workloadRoot
  if (typeof root !== 'string' || root === '') throw new Error('the B1 Host exposes no workload root')
  const controlPath = join(root, 'b1-control.json')
  const actionId = `acp-d-${randomUUID()}`
  const temporary = `${controlPath}.tmp-${actionId}`
  writeFileSync(temporary, JSON.stringify({ actionId, action, ...fields }), { mode: 0o600 })
  renameSync(temporary, controlPath)
  return await fixtureHelpers.waitForC1WorkEvent(
    root,
    event => event.kind === 'b1-fact' && event.actionId === actionId,
    `D control ${action}`,
    180_000,
  )
}

async function probe(host: SplitProcessHostHandle, sessionId: string): Promise<WorkEvent> {
  return await control(host, 'probe', { sessionId })
}

async function waitForToolPresence(
  host: SplitProcessHostHandle,
  sessionId: string,
  names: readonly string[],
  present: boolean,
  label: string,
): Promise<WorkEvent> {
  return await waitFor(label, async () => await probe(host, sessionId), result => {
    if (result.ok !== true || result.agentId !== sessionId) return false
    const toolNames = Array.isArray(result.toolNames) ? result.toolNames as string[] : []
    return present
      ? names.every(name => toolNames.includes(name))
      : names.every(name => !toolNames.includes(name))
  })
}

async function waitForScoped(
  host: SplitProcessHostHandle,
  sessionId: string,
  present: boolean,
  label: string,
): Promise<WorkEvent> {
  return await waitForToolPresence(host, sessionId, SCOPED_TOOLS, present, label)
}

/**
 * The real stdio connection child. The official MCP client first negotiates
 * with one short-lived probe child (which receives `server/discover`), so only
 * the child that received `initialize` is the one the production lease owns.
 */
async function realChildIdentity(proofPath: string, tag: string, label: string): Promise<KernelProcessIdentity> {
  const record = await waitForProof(proofPath,
    line => line.kind === 'initialize' && line.tag === tag, `${label}: real stdio initialize`)
  return await aliveIdentity(Number(record.pid), label)
}

async function childIdentityOfKind(
  proofPath: string,
  kind: string,
  tag: string,
  label: string,
): Promise<KernelProcessIdentity> {
  const record = await waitForProof(proofPath, line => line.kind === kind && line.tag === tag, `${label}: ${kind}`)
  return await aliveIdentity(Number(record.pid), label)
}

async function aliveIdentity(pid: number, label: string): Promise<KernelProcessIdentity> {
  expect(Number.isInteger(pid) && pid > 0, `${label}: real stdio child pid`).toBe(true)
  const observed = readKernelProcess(pid)
  if (observed.kind !== 'alive') {
    throw new Error(`${label}: the stdio proof names no live kernel process (${JSON.stringify({ pid, observed })})`)
  }
  return observed.identity
}

async function waitForChildTerminal(identity: KernelProcessIdentity, label: string): Promise<void> {
  const classification = await waitFor(label, () => sameKernelProcess(identity, readKernelProcess(identity.pid)),
    value => value === 'gone' || value === 'different', 120_000)
  expect(classification === 'gone' || classification === 'different', `${label}: real child terminal`).toBe(true)
}

/**
 * The child's own exit record. A production rollback can dispose the real
 * child before the worker observes a live kernel identity, so the child's
 * self-recorded SIGTERM/stdin-close exit is the available authoritative
 * terminal fact for that rejected admission. Normal retirement paths use the
 * captured kernel identity instead.
 */
async function waitForChildExitProof(
  proofPath: string,
  tag: string,
  pid: number,
  label: string,
): Promise<void> {
  await waitFor(label,
    () => readProof(proofPath).find(line => (line.kind === 'server-stdin-closed' || line.kind === 'server-sigterm')
      && line.tag === tag && Number(line.pid) === pid),
    line => line !== undefined, 60_000)
}

function managerRow(status: Record<string, any>, label: string): Record<string, any> {
  const rows = (status.entries ?? []).filter((entry: Record<string, any>) => entry.id === 'mcp-manager')
  expect(rows, `${label}: exactly ONE official mcp-manager Host row`).toHaveLength(1)
  expect(rows[0].state, `${label}: the mcp-manager row is active`).toBe('active')
  expect(Number.isInteger(rows[0].fiberUid), `${label}: the mcp-manager row has a live fiber`).toBe(true)
  return rows[0]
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

async function seedTui(
  scene: SplitProcessScene,
  label: string,
  seedPrompt: string,
): Promise<{ readonly client: SplitProcessClient; readonly sessionId: string; readonly workspace: string }> {
  const workspace = makeProjectRoot(join(scene.workDir, `${label}-workspace`))
  const dirs = clientDirectories(scene, label)
  const client = await scene.startClient({ label, home: dirs.home, cwd: workspace })
  await waitForFrame(client, frame => frame.includes('❯'), `${label}: composer`)
  const before = new Set(await scene.sessionIds())
  await client.submit(seedPrompt)
  const sessionId = await scene.waitForNewSessionId(before, `${label}: Session creation`)
  const header = await scene.waitForHostSessionHeader(sessionId, `${label}: Session header`)
  expect((header as Record<string, any>).cwd, `${label}: the TUI workspace is the Session cwd`).toBe(workspace)
  await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', `${label}: seed turn terminal`)
  return { client, sessionId, workspace }
}

test('production Streamable HTTP MCP admission replays the real Session and retires its HTTP stream at close and EOF', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  const fixtures: HttpFixture[] = []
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
    const managerBefore = managerRow(statusBefore, 'initial')
    peer = await enableAcp(scene)
    const seedA = await seedTui(scene, 'd-http-tui-a', `B1_PLAIN_A ${randomUUID().slice(0, 8)}`)
    const sessionA = seedA.sessionId
    const workspaceA = seedA.workspace
    const workspaceB = makeProjectRoot(join(scene.workDir, 'd-http-workspace-b'))
    const otherCwd = makeProjectRoot(join(scene.workDir, 'd-http-other-cwd'))
    const openedMain = await openView(scene, host, 'http-main')
    views.push(openedMain.view)
    carriers.push(openedMain.carrier)
    expect(openedMain.initialized.agentCapabilities?.mcpCapabilities, 'the View advertises standard HTTP and not SSE')
      .toMatchObject({ http: true, sse: false })

    // ── HTTP-only session/new: real discovery, tools/list, tools/call, GET
    //    stream and exact close retirement.
    const headersNew = httpHeaderValues()
    const fixtureNew = await startHttpFixture('http-new', headersNew)
    fixtures.push(fixtureNew)
    const nonceNew = `d-http-new-${randomUUID().slice(0, 8)}`
    const createdNew = await openedMain.view.request(acp.methods.agent.session.new, {
      cwd: workspaceA,
      mcpServers: [httpDeclaration('b1scope', fixtureNew.url, headersNew)],
    })
    const sessionNew = String(createdNew.sessionId)
    expect(sessionNew.length, 'HTTP session/new returns a real created Session').toBeGreaterThan(0)
    const headerNew = await scene.waitForHostSessionHeader(sessionNew, 'HTTP Session header')
    expect((headerNew as Record<string, any>).cwd, 'the created Session keeps the requested workspace').toBe(workspaceA)
    await waitForScoped(host, sessionNew, true, 'HTTP scoped tools present')
    const beforeNewEcho = scene.sessionEvents(sessionNew)?.length ?? 0
    const echoNew = await openedMain.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionNew,
      prompt: [{ type: 'text', text: `B1_ECHO_A ${nonceNew}` }],
    })
    expect(echoNew.stopReason, 'the HTTP scoped echo answers end_turn').toBe('end_turn')
    await scene.waitForSessionEvent(sessionNew, beforeNewEcho, event => event.type === 'turn/end', 'HTTP echo turn/end')
    const newEvents = (scene.sessionEvents(sessionNew) ?? []).slice(beforeNewEcho)
    const newCall = findToolCall(newEvents, ECHO_TOOL)
    const newResult = findToolResult(newEvents, toolCallIdOf(newCall))
    expect(toolResultText(newResult), 'the real HTTP MCP echo result carries the exact nonce').toContain(`b0-echo:${nonceNew}`)
    const newList = await fixtureNew.waitForEvent(event => event.kind === 'request' && event.rpcMethod === 'tools/list'
      && event.path === '/mcp', 'HTTP tools/list on /mcp')
    expect(headerMatches(newList), 'the exact declared HTTP headers reached tools/list').toBe(true)
    const newCallRequest = await fixtureNew.waitForEvent(event => event.kind === 'request' && event.rpcMethod === 'tools/call'
      && event.path === '/mcp', 'HTTP tools/call on /mcp')
    expect(headerMatches(newCallRequest), 'the exact declared HTTP headers reached tools/call').toBe(true)
    const newToolCall = await fixtureNew.waitForEvent(event => event.kind === 'tools/call' && event.name === 'echo'
      && event.nonceDigest === digest16(nonceNew), 'HTTP echo tools/call exact nonce')
    expect(newToolCall.rpcId, 'the real fixture observed the exact tools/call rpc id').toBeDefined()
    const newStream = await fixtureNew.waitForEvent(event => event.kind === 'sse-open' && event.path === '/mcp',
      'HTTP GET stream open')
    expect(await openedMain.view.request(acp.methods.agent.session.close, { sessionId: sessionNew }),
      'HTTP close detaches with a real terminal').toEqual({})
    await waitForScoped(host, sessionNew, false, 'HTTP scoped tools absent after close')
    await fixtureNew.waitForEvent(event => event.kind === 'sse-close' && event.streamId === newStream.streamId,
      'HTTP GET stream closed before fixture teardown')
    const reborrow = await attachWhenAttachable(openedMain.view, acp.methods.agent.session.resume, {
      sessionId: sessionNew,
      cwd: workspaceA,
      mcpServers: [],
    }, 'HTTP Session reborrow')
    expect(reborrow.sessionId === undefined || reborrow.sessionId === sessionNew).toBe(true)
    expect(await openedMain.view.request(acp.methods.agent.session.close, { sessionId: sessionNew }),
      'the reborrowed HTTP Session closes').toEqual({})

    // ── TUI Session resume: the request cwd never changes the child transport,
    //    and another Agent never sees or reaches the HTTP tools.
    const headersTui = httpHeaderValues()
    const fixtureTui = await startHttpFixture('http-tui', headersTui)
    fixtures.push(fixtureTui)
    const nonceTui = `d-http-tui-${randomUUID().slice(0, 8)}`
    await attachWhenAttachable(openedMain.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [httpDeclaration('b1scope', fixtureTui.url, headersTui)],
    }, 'TUI HTTP resume')
    await waitForScoped(host, sessionA, true, 'TUI HTTP scoped tools present')
    const createdB = await openedMain.view.request(acp.methods.agent.session.new, {
      cwd: workspaceB,
      mcpServers: [],
    })
    const sessionB = String(createdB.sessionId)
    await waitForScoped(host, sessionB, false, 'B has no HTTP scoped tools')
    const tuiEchoNonce = `d-http-tui-echo-${randomUUID().slice(0, 8)}`
    const beforeTuiEcho = scene.sessionEvents(sessionA)?.length ?? 0
    await openedMain.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: `B1_ECHO_A ${tuiEchoNonce}` }],
    })
    await scene.waitForSessionEvent(sessionA, beforeTuiEcho, event => event.type === 'turn/end', 'TUI HTTP echo turn/end')
    await fixtureTui.waitForEvent(event => event.kind === 'tools/call' && event.name === 'echo'
      && event.nonceDigest === digest16(tuiEchoNonce), 'TUI HTTP echo tools/call exact nonce')
    const httpCallsBeforeB = fixtureTui.requests.filter(request => request.method === 'tools/call').length
    const beforeB = scene.sessionEvents(sessionB)?.length ?? 0
    const nonceB = `d-http-b-${randomUUID().slice(0, 8)}`
    const echoB = await openedMain.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionB,
      prompt: [{ type: 'text', text: `B1_ECHO_B ${nonceB}` }],
    })
    expect(echoB.stopReason, 'B settles its own turn').toBe('end_turn')
    await scene.waitForSessionEvent(sessionB, beforeB, event => event.type === 'turn/end', 'B HTTP isolation turn/end')
    const bCall = findToolCall((scene.sessionEvents(sessionB) ?? []).slice(beforeB), ECHO_TOOL)
    const bResult = findToolResult((scene.sessionEvents(sessionB) ?? []).slice(beforeB), toolCallIdOf(bCall))
    expect(toolResultCode(bResult), 'B same-name call is UNKNOWN_TOOL').toBe('UNKNOWN_TOOL')
    expect(fixtureTui.requests.filter(request => request.method === 'tools/call').length,
      'B never reached the TUI HTTP endpoint').toBe(httpCallsBeforeB)

    // ── A live TUI hold defers retirement: close detaches only, the mount's
    //    real stream stays open until the exact held call settles.
    fixtureTui.resetHold()
    const heldNonce = `d-http-hold-${randomUUID().slice(0, 8)}`
    const heldPrompt = `B1_HOLD_A ${heldNonce}`
    const beforeHeld = scene.sessionEvents(sessionA)?.length ?? 0
    await seedA.client.submit(heldPrompt)
    const heldCall = await scene.waitForSessionEvent(sessionA, beforeHeld,
      event => event.type === 'tool/call' && eventData(event).name === HOLD_TOOL, 'HTTP durable TUI hold tool/call')
    const heldCallId = toolCallIdOf(heldCall)
    await fixtureTui.waitForEvent(event => event.kind === 'hold-received', 'HTTP real hold received')
    const heldStream = [...fixtureTui.sse].at(-1)
    expect(heldStream, 'the hold happened on a real GET stream').toBeDefined()
    expect(await openedMain.view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'close with a live TUI HTTP tool detaches with a real terminal').toEqual({})
    expect(fixtureTui.sse.find(stream => stream.id === heldStream!.id)?.closedAt,
      'close must not abort the live HTTP stream').toBeUndefined()
    expect(findToolResult((scene.sessionEvents(sessionA) ?? []).slice(beforeHeld), heldCallId),
      'close must not fabricate the held HTTP tool result').toBeUndefined()
    await expectAcpFailure(
      openedMain.view.request(acp.methods.agent.session.resume, {
        sessionId: sessionA,
        cwd: workspaceA,
        mcpServers: [],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_VIEW_BUSY' },
      'same-connection HTTP reattach while retiring',
    )
    fixtureTui.releaseHold()
    const heldResult = await scene.waitForSessionEvent(sessionA, beforeHeld,
      event => event.type === 'tool/result' && toolResultCallIdOf(event) === heldCallId, 'HTTP held TUI tool/result')
    expect(toolResultText(heldResult), 'the held HTTP result carries its exact nonce').toContain(`b0-hold:${heldNonce}`)
    await scene.waitForSessionEvent(sessionA, beforeHeld,
      event => event.type === 'turn/end' && eventData(event).reason?.kind === 'completed', 'HTTP held TUI turn terminal')
    await waitForScoped(host, sessionA, false, 'HTTP scoped tools absent after deferred retirement')
    await fixtureTui.waitForEvent(event => event.kind === 'sse-close' && event.streamId === heldStream!.id,
      'the deferred HTTP stream closed after the TUI terminal')
    const beforeAfterHold = scene.sessionEvents(sessionA)?.length ?? 0
    await seedA.client.submit(`B1_PLAIN_A ${randomUUID().slice(0, 8)}`)
    await scene.waitForSessionEvent(sessionA, beforeAfterHold,
      event => event.type === 'turn/end' && eventData(event).reason?.kind === 'completed', 'TUI continues after HTTP retirement')

    // ── session/load + HTTP replays the real durable user marker and mounts a
    //    fresh stream; the physical EOF retires it and the claim reborrows.
    const headersLoad = httpHeaderValues()
    const fixtureLoad = await startHttpFixture('http-load', headersLoad)
    fixtures.push(fixtureLoad)
    const loadRequests = fixtureLoad.requests.length
    await attachWhenAttachable(openedMain.view, acp.methods.agent.session.load, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [httpDeclaration('b1scope', fixtureLoad.url, headersLoad)],
    }, 'HTTP Session load')
    const replay = await openedMain.view.waitForUpdate(sessionA,
      update => update.update?.sessionUpdate === 'user_message_chunk'
        && typeof update.update?.content?.text === 'string'
        && update.update.content.text.includes(heldPrompt), 'HTTP load replay of the durable TUI marker')
    expect(replay.ordinal, 'the replay update has a real ordered identity').toBeGreaterThan(0)
    await fixtureLoad.waitForEvent(event => event.kind === 'request' && event.rpcMethod === 'tools/list'
      && event.path === '/mcp', 'HTTP load tools/list')
    const loadStream = await fixtureLoad.waitForEvent(event => event.kind === 'sse-open' && event.path === '/mcp',
      'HTTP load stream open')
    const loadNonce = `d-http-load-${randomUUID().slice(0, 8)}`
    const beforeLoadEcho = scene.sessionEvents(sessionA)?.length ?? 0
    const loadEcho = await openedMain.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: `B1_ECHO_A ${loadNonce}` }],
    })
    expect(loadEcho.stopReason, 'the loaded HTTP View executes a real scoped echo').toBe('end_turn')
    await scene.waitForSessionEvent(sessionA, beforeLoadEcho, event => event.type === 'turn/end', 'HTTP load echo turn/end')
    await fixtureLoad.waitForEvent(event => event.kind === 'tools/call' && event.name === 'echo'
      && event.nonceDigest === digest16(loadNonce), 'HTTP load echo tools/call exact nonce')
    expect(fixtureLoad.requests.length).toBeGreaterThan(loadRequests)
    const eofTerminal = track(openedMain.carrier.waitTerminal(120_000))
    await openedMain.carrier.close()
    expect((await eofTerminal.pending).ok, 'the HTTP physical carrier reached a real terminal').toBe(true)
    await waitForScoped(host, sessionA, false, 'HTTP load scoped tools absent after physical EOF')
    await fixtureLoad.waitForEvent(event => event.kind === 'sse-close' && event.streamId === loadStream.streamId,
      'HTTP load stream closed after physical EOF')
    const openedReborrow = await openView(scene, host, 'http-reborrow')
    views.push(openedReborrow.view)
    carriers.push(openedReborrow.carrier)
    await attachWhenAttachable(openedReborrow.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [],
    }, 'HTTP reborrow after physical EOF')
    expect(await openedReborrow.view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'the post-EOF HTTP reborrow closes').toEqual({})
    await openedReborrow.view.close()
    await openedReborrow.carrier.close()

    // ── Runtime Peer Off retires the next mount's stream; Peer On admits a
    //    fresh HTTP mount on the same exact Session.
    const headersOff = httpHeaderValues()
    const fixtureOff = await startHttpFixture('http-off', headersOff)
    fixtures.push(fixtureOff)
    const openedOff = await openView(scene, host, 'http-off')
    views.push(openedOff.view)
    carriers.push(openedOff.carrier)
    const offNonce = `d-http-off-${randomUUID().slice(0, 8)}`
    await attachWhenAttachable(openedOff.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [httpDeclaration('b1scope', fixtureOff.url, headersOff)],
    }, 'HTTP Off mount')
    await waitForScoped(host, sessionA, true, 'HTTP Off scoped tools present')
    const offStream = await fixtureOff.waitForEvent(event => event.kind === 'sse-open' && event.path === '/mcp',
      'HTTP Off stream open')
    const offTerminal = track(openedOff.carrier.waitTerminal(120_000))
    expect(await scene.acpAccess(peer, false), 'the runtime ACP listener is disabled').toMatchObject({
      ok: true,
      status: 'disabled',
    })
    expect((await offTerminal.pending).ok, 'the runtime Off carrier reached a real terminal').toBe(true)
    await waitForScoped(host, sessionA, false, 'HTTP Off scoped tools absent')
    await fixtureOff.waitForEvent(event => event.kind === 'sse-close' && event.streamId === offStream.streamId,
      'the Off mount stream closed')
    expect(hostIdentity(await scene.hostStatus(host)), 'the Host identity survives runtime Off').toEqual(identityBefore)
    expect(managerRow(await scene.hostStatus(host), 'after HTTP Off').fiberUid, 'the manager row was not replaced')
      .toBe(managerBefore.fiberUid)
    expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled again').toMatchObject({
      ok: true,
      status: 'enabled',
    })
    const headersOn = httpHeaderValues()
    const fixtureOn = await startHttpFixture('http-on', headersOn)
    fixtures.push(fixtureOn)
    const openedOn = await openView(scene, host, 'http-on')
    views.push(openedOn.view)
    carriers.push(openedOn.carrier)
    const onNonce = `d-http-on-${randomUUID().slice(0, 8)}`
    await attachWhenAttachable(openedOn.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [httpDeclaration('b1scope', fixtureOn.url, headersOn)],
    }, 'HTTP On mount')
    await waitForScoped(host, sessionA, true, 'HTTP On scoped tools present')
    await fixtureOn.waitForEvent(event => event.kind === 'request' && event.rpcMethod === 'tools/list'
      && event.path === '/mcp', 'HTTP On real discovery')
    const beforeOnEcho = scene.sessionEvents(sessionA)?.length ?? 0
    const onEcho = await openedOn.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: `B1_ECHO_A ${onNonce}` }],
    })
    expect(onEcho.stopReason, 'the re-enabled listener admits a real HTTP echo').toBe('end_turn')
    await scene.waitForSessionEvent(sessionA, beforeOnEcho, event => event.type === 'turn/end', 'HTTP On echo turn/end')
    const onStream = [...fixtureOn.sse].at(-1)
    expect(onStream, 'the On mount opened a real GET stream').toBeDefined()
    expect(await openedOn.view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'the On mount closes with a real detach').toEqual({})
    await waitForScoped(host, sessionA, false, 'HTTP On scoped tools absent after close')
    await fixtureOn.waitForEvent(event => event.kind === 'sse-close' && event.streamId === onStream!.id,
      'the On mount stream closed')
    await openedOn.view.close()
    await openedOn.carrier.close()

    // ── Final: every run-owned HTTP stream is closed before fixture teardown,
    //    and the Host/manager owners were never replaced.
    for (const fixture of fixtures) {
      for (const stream of fixture.sse) {
        await fixture.waitForEvent(event => event.kind === 'sse-close' && event.streamId === stream.id,
          `${fixture.tag}: run-owned stream close`)
      }
      await fixture.close()
    }
    const statusAfter = await scene.hostStatus(host)
    expect(hostIdentity(statusAfter), 'the real Host identity survives every HTTP boundary').toEqual(identityBefore)
    expect(managerRow(statusAfter, 'final').fiberUid, 'the official mcp-manager row was not replaced').toBe(managerBefore.fiberUid)
    expect(await scene.acpAccess(peer), 'the peer still reads the enabled listener').toMatchObject({ ok: true, status: 'enabled' })
  } catch (error) {
    primaryError = error
  } finally {
    for (const view of views) {
      try { await view.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const carrier of carriers) {
      try { await carrier.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const fixture of fixtures) {
      try { await fixture.close() } catch (error) { cleanupErrors.push(asError(error)) }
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
    primaryError === undefined ? 'ACP-D HTTP case cleanup failed' : 'ACP-D HTTP case and cleanup failed',
  )
})

test('production mixed stdio and HTTP MCP admission rolls back real transports and classifies startup and declaration failures', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  const fixtures: HttpFixture[] = []
  const views: SplitAcpViewClient[] = []
  const carriers: AcpCarrier[] = []
  let primaryError: unknown
  const cleanupErrors: Error[] = []
  try {
    host = await scene.startHost({ scenario: 'acp-scoped-mcp-b1' })
    expect(host.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    const workRoot = host.workloadRoot
    expect(workRoot, 'the B1 Host exposes its workload root').toBeTypeOf('string')
    const proofPath = join(workRoot!, 'd-http-mixed-stdio.jsonl')
    const statusBefore = await scene.hostStatus(host)
    const identityBefore = hostIdentity(statusBefore)
    const managerBefore = managerRow(statusBefore, 'initial')
    peer = await enableAcp(scene)
    const seedA = await seedTui(scene, 'd-mixed-tui-a', `B1_PLAIN_A ${randomUUID().slice(0, 8)}`)
    const sessionLive = seedA.sessionId
    const workspaceA = seedA.workspace
    const mixWorkspace = makeProjectRoot(join(scene.workDir, 'd-mixed-workspace'))
    const openedMain = await openView(scene, host, 'mixed-main')
    views.push(openedMain.view)
    carriers.push(openedMain.carrier)

    // ── Mixed rollback: the fail-list endpoint refuses the whole admission
    //    after the real stdio child and the normal HTTP stream already exist.
    const headersFail = httpHeaderValues()
    const fixtureFail = await startHttpFixture('mixed-fail', headersFail)
    fixtures.push(fixtureFail)
    const stdioFailTag = 'd-mixed-fail-stdio'
    const stdioFailNonce = `d-mixed-fail-${randomUUID().slice(0, 8)}`
    const failed = await expectAcpFailure(
      openedMain.view.request(acp.methods.agent.session.new, {
        cwd: mixWorkspace,
        mcpServers: [
          stdioDeclaration(host, { tag: stdioFailTag, proof: proofPath, nonce: stdioFailNonce, name: 'dmixedfailstdio' }),
          httpDeclaration('d-http-ok', fixtureFail.url, headersFail),
          httpDeclaration('d-http-fail-list', fixtureFail.failListUrl, headersFail),
        ],
      }),
      { rpcCode: -32603, dataCode: 'LOCAL_ACP_MCP_START_FAILED' },
      'mixed fail-list rollback',
    )
    const failedSession = String(failed.data?.sessionId ?? '')
    expect(failedSession.length, 'the mixed rollback keeps the authoritative created Session id').toBeGreaterThan(0)
    // The production rollback disposes the real stdio child before the request
    // rejects, so the child's own initialize proof plus its self-recorded exit
    // are the available authoritative facts (no live identity window survives).
    const rollbackInitialize = await waitForProof(proofPath,
      line => line.kind === 'initialize' && line.tag === stdioFailTag, 'mixed rollback real stdio initialize')
    await waitForChildExitProof(proofPath, stdioFailTag, Number(rollbackInitialize.pid),
      'mixed rollback stdio exit')
    await fixtureFail.waitForEvent(event => event.kind === 'request' && event.rpcMethod === 'tools/list'
      && event.path === '/mcp', 'mixed rollback normal tools/list')
    await fixtureFail.waitForEvent(event => event.kind === 'request' && event.rpcMethod === 'tools/list'
      && event.path === '/fail-list', 'mixed rollback fail-list tools/list')
    const rollbackStream = await fixtureFail.waitForEvent(event => event.kind === 'sse-open' && event.path === '/mcp',
      'mixed rollback normal stream open')
    await fixtureFail.waitForEvent(event => event.kind === 'sse-close' && event.streamId === rollbackStream.streamId,
      'mixed rollback normal stream closed')
    await waitForToolPresence(host, failedSession, [
      'mcp__d-http-ok__echo',
      'mcp__d-http-fail-list__echo',
      'mcp__dmixedfailstdio__echo',
    ], false, 'mixed rollback leaves no scoped tools')
    const recovered = await attachWhenAttachable(openedMain.view, acp.methods.agent.session.resume, {
      sessionId: failedSession,
      cwd: mixWorkspace,
      mcpServers: [],
    }, 'mixed rollback Session resume')
    expect(recovered.sessionId === undefined || recovered.sessionId === failedSession).toBe(true)
    const beforeRollbackPrompt = scene.sessionEvents(failedSession)?.length ?? 0
    const rollbackPrompt = await openedMain.view.request(acp.methods.agent.session.prompt, {
      sessionId: failedSession,
      prompt: [{ type: 'text', text: `B1_PLAIN_A ${randomUUID().slice(0, 8)}` }],
    })
    expect(rollbackPrompt.stopReason, 'the rolled-back Session runs a real plain turn').toBe('end_turn')
    await scene.waitForSessionEvent(failedSession, beforeRollbackPrompt,
      event => event.type === 'turn/end', 'mixed rollback plain turn terminal')
    expect(await openedMain.view.request(acp.methods.agent.session.close, { sessionId: failedSession }),
      'the rolled-back Session closes').toEqual({})

    // ── Mixed success: stdio + two HTTP transports, a real HTTP 500 call
    //    result, and complete retirement at close.
    const headersMix = httpHeaderValues()
    const fixtureMix = await startHttpFixture('mixed-ok', headersMix)
    fixtures.push(fixtureMix)
    const stdioMixTag = 'b1h4stdio'
    const stdioMixNonce = `d-mixed-ok-${randomUUID().slice(0, 8)}`
    const mixed = await openedMain.view.request(acp.methods.agent.session.new, {
      cwd: mixWorkspace,
      mcpServers: [
        stdioDeclaration(host, { tag: stdioMixTag, proof: proofPath, nonce: stdioMixNonce, name: 'b1h4stdio' }),
        httpDeclaration('b1httpok', fixtureMix.url, headersMix),
        httpDeclaration('b1scope', fixtureMix.failCallUrl, headersMix),
      ],
    })
    const mixedSession = String(mixed.sessionId)
    expect(mixedSession.length, 'the mixed success creates a real Session').toBeGreaterThan(0)
    await waitForToolPresence(host, mixedSession, [
      'mcp__b1h4stdio__echo',
      'mcp__b1httpok__echo',
      FAIL_TOOL,
    ], true, 'mixed success exposes three scoped tool sets')
    await fixtureMix.waitForEvent(event => event.kind === 'request' && event.rpcMethod === 'tools/list'
      && event.path === '/mcp', 'mixed success normal tools/list')
    await fixtureMix.waitForEvent(event => event.kind === 'request' && event.rpcMethod === 'tools/list'
      && event.path === '/fail-call', 'mixed success fail-call tools/list')
    const mixedStream = await fixtureMix.waitForEvent(event => event.kind === 'sse-open' && event.path === '/mcp',
      'mixed success normal GET stream open')
    const mixedChild = await realChildIdentity(proofPath, stdioMixTag, 'mixed success stdio')
    const failCallNonce = `d-mixed-call-${randomUUID().slice(0, 8)}`
    const beforeFailCall = scene.sessionEvents(mixedSession)?.length ?? 0
    const failCallPrompt = await openedMain.view.request(acp.methods.agent.session.prompt, {
      sessionId: mixedSession,
      prompt: [{ type: 'text', text: `B1_FAIL_A ${failCallNonce}` }],
    })
    expect(failCallPrompt.stopReason, 'the HTTP 500 tool result still ends its turn normally').toBe('end_turn')
    await scene.waitForSessionEvent(mixedSession, beforeFailCall,
      event => event.type === 'turn/end', 'mixed HTTP 500 turn terminal')
    const failCallEvents = (scene.sessionEvents(mixedSession) ?? []).slice(beforeFailCall)
    const failCallCall = findToolCall(failCallEvents, FAIL_TOOL)
    const failCallResult = findToolResult(failCallEvents, toolCallIdOf(failCallCall))
    expect(eventData(failCallResult).message?.isError, 'the HTTP 500 call produced a durable isError result').toBe(true)
    await fixtureMix.waitForEvent(event => event.kind === 'request' && event.rpcMethod === 'tools/call'
      && event.path === '/fail-call' && headerMatches(event), 'mixed fail-call exact headers')
    expect(fixtureMix.requests.filter(request => request.method === 'tools/call' && request.path === '/mcp'),
      'the fail tool never reached the normal HTTP endpoint').toHaveLength(0)
    expect(await openedMain.view.request(acp.methods.agent.session.close, { sessionId: mixedSession }),
      'the mixed success closes with a real detach').toEqual({})
    await waitForToolPresence(host, mixedSession, [
      'mcp__b1h4stdio__echo',
      'mcp__b1httpok__echo',
      FAIL_TOOL,
    ], false, 'mixed success leaves no scoped tools')
    await waitForChildTerminal(mixedChild, 'mixed success stdio terminal')
    await fixtureMix.waitForEvent(event => event.kind === 'sse-close' && event.streamId === mixedStream.streamId,
      'mixed success normal stream closed')

    // ── A held HTTP startup is cancelled by the physical carrier EOF within
    //    the fixed 20s startup budget; the same Agent is reborrowable.
    const headersHold = httpHeaderValues()
    const fixtureHold = await startHttpFixture('mixed-hold', headersHold)
    fixtures.push(fixtureHold)
    const openedHold = await openView(scene, host, 'mixed-hold')
    views.push(openedHold.view)
    carriers.push(openedHold.carrier)
    const holdPending = track(attachWhenAttachable(openedHold.view, acp.methods.agent.session.resume, {
      sessionId: sessionLive,
      cwd: workspaceA,
      mcpServers: [httpDeclaration('b1scope', fixtureHold.holdStartupUrl, headersHold)],
    }, 'held HTTP startup resume'))
    const holdDispatchAt = Date.now()
    const holdRequest = await fixtureHold.waitForEvent(event => event.kind === 'request'
      && event.path === '/hold-startup' && event.time >= holdDispatchAt && headerMatches(event),
      'held HTTP startup exact request headers')
    await fixtureHold.waitForEvent(event => event.kind === 'startup-held' && event.time >= holdDispatchAt,
      'held HTTP startup response held open')
    expect(fixtureHold.events.some(event => event.kind === 'startup-held-closed' && event.time >= holdDispatchAt),
      'the held startup is still open before the physical EOF').toBe(false)
    const holdEofAt = Date.now()
    await openedHold.carrier.close()
    const holdOutcome = await holdPending.pending
    expect(holdOutcome.ok, 'the physical EOF rejects the pending held-startup request').toBe(false)
    const heldClosed = await fixtureHold.waitForEvent(event => event.kind === 'startup-held-closed'
      && event.rpcId === holdRequest.rpcId && event.time >= holdDispatchAt, 'held HTTP startup closed by EOF')
    expect(heldClosed.time - holdEofAt, 'the held startup closed before the independent 20s budget').toBeLessThan(20_000)
    await waitForScoped(host, sessionLive, false, 'held HTTP startup left no scoped tool')
    const openedAfterHold = await openView(scene, host, 'mixed-after-hold')
    views.push(openedAfterHold.view)
    carriers.push(openedAfterHold.carrier)
    await attachWhenAttachable(openedAfterHold.view, acp.methods.agent.session.resume, {
      sessionId: sessionLive,
      cwd: workspaceA,
      mcpServers: [],
    }, 'reborrow after held HTTP startup EOF')
    const beforeAfterHoldPrompt = scene.sessionEvents(sessionLive)?.length ?? 0
    const afterHoldPrompt = await openedAfterHold.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionLive,
      prompt: [{ type: 'text', text: `B1_PLAIN_A ${randomUUID().slice(0, 8)}` }],
    })
    expect(afterHoldPrompt.stopReason, 'the same Agent works after the held-startup EOF').toBe('end_turn')
    await scene.waitForSessionEvent(sessionLive, beforeAfterHoldPrompt,
      event => event.type === 'turn/end', 'plain turn after held HTTP startup EOF')
    expect(await openedAfterHold.view.request(acp.methods.agent.session.close, { sessionId: sessionLive }),
      'the post-hold view closes').toEqual({})
    await openedAfterHold.view.close()
    await openedAfterHold.carrier.close()

    // ── A legal but already closed loopback port is a real START_FAILED with
    //    the authoritative created Session id, and the Session is recoverable.
    const closedWire = await startScopedMcpHttpServer({ tag: 'mixed-closed-wire' })
    const closedWireUrl = closedWire.url
    await closedWire.close()
    const headersClosed = httpHeaderValues()
    const wireFailure = await expectAcpFailure(
      openedMain.view.request(acp.methods.agent.session.new, {
        cwd: mixWorkspace,
        mcpServers: [httpDeclaration('b1wire', closedWireUrl, headersClosed)],
      }),
      { rpcCode: -32603, dataCode: 'LOCAL_ACP_MCP_START_FAILED' },
      'closed loopback wire',
    )
    const wireSession = String(wireFailure.data?.sessionId ?? '')
    expect(wireSession.length, 'the refused wire keeps the authoritative created Session id').toBeGreaterThan(0)
    await waitForToolPresence(host, wireSession, ['mcp__b1wire__echo'], false, 'refused wire published no tool')
    const wireRecovered = await attachWhenAttachable(openedMain.view, acp.methods.agent.session.resume, {
      sessionId: wireSession,
      cwd: mixWorkspace,
      mcpServers: [],
    }, 'refused wire Session recovery')
    expect(wireRecovered.sessionId === undefined || wireRecovered.sessionId === wireSession).toBe(true)
    expect(await openedMain.view.request(acp.methods.agent.session.close, { sessionId: wireSession }),
      'the refused wire Session closes').toEqual({})

    // ── Legacy SSE and an invalid HTTP header are refused before any effect.
    const headersLive = httpHeaderValues()
    const fixtureLive = await startHttpFixture('mixed-declaration', headersLive)
    fixtures.push(fixtureLive)
    const countsBefore = await control(host, 'probe')
    const startsBefore = readProof(proofPath).filter(line => line.kind === 'server-start').length
    const requestsBefore = fixtureLive.requests.length
    await expectAcpFailure(
      openedMain.view.request(acp.methods.agent.session.new, {
        cwd: mixWorkspace,
        mcpServers: [{ name: 'legacy', type: 'sse', url: fixtureLive.url, headers: [] }],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_MCP_INVALID_DECLARATION' },
      'Legacy SSE declaration',
    )
    await expectAcpFailure(
      openedMain.view.request(acp.methods.agent.session.new, {
        cwd: mixWorkspace,
        mcpServers: [{
          name: 'badheader',
          type: 'http',
          url: fixtureLive.url,
          headers: [{ name: 'Bad Header', value: 'not-sent' }],
        }],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_MCP_INVALID_DECLARATION' },
      'invalid HTTP header declaration',
    )
    const countsAfter = await control(host, 'probe')
    expect(countsAfter.sessionCount, 'invalid declarations created no Session').toBe(countsBefore.sessionCount)
    expect(countsAfter.agentCount, 'invalid declarations created no Agent').toBe(countsBefore.agentCount)
    expect(readProof(proofPath).filter(line => line.kind === 'server-start').length,
      'invalid declarations spawned no stdio child').toBe(startsBefore)
    expect(fixtureLive.requests.length, 'invalid HTTP declarations sent no network request').toBe(requestsBefore)

    // ── Final: every run-owned stream/held startup is settled before fixture
    //    close, and the Host/manager owners were never replaced.
    for (const fixture of fixtures) {
      for (const stream of fixture.sse) {
        await fixture.waitForEvent(event => event.kind === 'sse-close' && event.streamId === stream.id,
          `${fixture.tag}: run-owned stream close`)
      }
      const held = fixture.events.filter(event => event.kind === 'startup-held').length
      const heldClosed = fixture.events.filter(event => event.kind === 'startup-held-closed').length
      expect(held, `${fixture.tag}: every held startup is settled before fixture teardown`).toBe(heldClosed)
      await fixture.close()
    }
    const statusAfter = await scene.hostStatus(host)
    expect(hostIdentity(statusAfter), 'the real Host identity survives the mixed boundaries').toEqual(identityBefore)
    expect(managerRow(statusAfter, 'final').fiberUid, 'the official mcp-manager row was not replaced').toBe(managerBefore.fiberUid)
    expect(await scene.acpAccess(peer), 'the peer still reads the enabled listener').toMatchObject({ ok: true, status: 'enabled' })
  } catch (error) {
    primaryError = error
  } finally {
    for (const view of views) {
      try { await view.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const carrier of carriers) {
      try { await carrier.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const fixture of fixtures) {
      try { await fixture.close() } catch (error) { cleanupErrors.push(asError(error)) }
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
    primaryError === undefined ? 'ACP-D HTTP case cleanup failed' : 'ACP-D HTTP case and cleanup failed',
  )
})
