/**
 * Split-process business anchor: real ACP scoped stdio MCP.
 *
 * One real packed Host, real TUI and ACP clients, the production ACP v1 View
 * and its real official `mcp-client` stdio children. This file proves the
 * production `session/new|resume|close` admission/isolation/error and deferred
 * retirement classes that the parser and direct owner tests cannot reach.
 * The controlled provider model and the run-owned stdio fixture are the only
 * stand-ins; every tool call, durable event and OS child terminal is real.
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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

const ECHO_TOOL = 'mcp__b1scope__echo'
const HOLD_TOOL = 'mcp__b1scope__hold'
const FAIL_TOOL = 'mcp__b1scope__fail'
const GLOBAL_MARKER = 'GLOBAL_ONLY'
const SCOPED_TOOLS = [ECHO_TOOL, HOLD_TOOL, FAIL_TOOL] as const

interface AcpFailure {
  readonly code?: number
  readonly data?: Record<string, any>
  readonly message?: string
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
  const callId = eventData(event).callId
  if (typeof callId !== 'string' || callId === '') {
    throw new Error('the durable tool/call carries no real callId')
  }
  return callId
}

function toolResultCallIdOf(event: SessionEvent | undefined): string {
  const callId = eventData(event).message?.toolCallId
  return typeof callId === 'string' ? callId : ''
}

function toolResultCode(event: SessionEvent | undefined): unknown {
  return eventData(event).error?.code
}

function findToolCall(events: readonly SessionEvent[], name: string): SessionEvent | undefined {
  return events.find(event => event.type === 'tool/call' && eventData(event).name === name)
}

function findToolResult(events: readonly SessionEvent[], callId: string): SessionEvent | undefined {
  if (callId === '') throw new Error('a real tool call id is required to correlate its result')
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

function serverCallCount(proofPath: string, tag: string): number {
  return proofOfTag(proofPath, 'tools/call', tag).length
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
    readonly holdArm?: string
    readonly holdRelease?: string
    readonly hangStartup?: boolean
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
      ...(options.holdArm === undefined ? [] : [{ name: 'B0_HOLD_ARM', value: options.holdArm }]),
      ...(options.holdRelease === undefined ? [] : [{ name: 'B0_HOLD_RELEASE', value: options.holdRelease }]),
      ...(options.hangStartup === true ? [{ name: 'B0_HANG_STARTUP', value: '1' }] : []),
      ...(options.extraEnv ?? []),
    ],
  }
}

async function enableAcp(scene: SplitProcessScene): Promise<QualificationClientHandle> {
  const peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
  const initial = await scene.acpAccess(peer)
  expect(initial, 'the runtime ACP listener starts disabled').toMatchObject({ ok: true, status: 'disabled' })
  expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled').toMatchObject({
    ok: true,
    status: 'enabled',
  })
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

/** Retry only the expected short-lived fence after a released claim. */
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
  // The Host fixture only ever observes the published path; publish atomically
  // so it never parses a partially written control file.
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

/** Validate the real B1 control probe before any presence/absence decision. */
function probeToolNames(result: WorkEvent, sessionId: string, label: string): string[] {
  expect(result.ok, `${label}: the control probe succeeded`).toBe(true)
  expect(result.sessionId, `${label}: the probe names the exact Session`).toBe(sessionId)
  expect(result.agentId, `${label}: the probe resolves the exact live Agent`).toBe(sessionId)
  expect(Number.isInteger(result.hostPid) && result.hostPid > 0, `${label}: the probe names the real Host pid`).toBe(true)
  expect(Array.isArray(result.toolNames), `${label}: the probe carries the real tool schema array`).toBe(true)
  return result.toolNames as string[]
}

/** Validate the real Host Agent/Session counts before comparing two snapshots. */
function probeCounts(result: WorkEvent, label: string): { readonly agentCount: number; readonly sessionCount: number } {
  expect(result.ok, `${label}: the control probe succeeded`).toBe(true)
  expect(Number.isInteger(result.agentCount) && result.agentCount >= 0, `${label}: real Agent count`).toBe(true)
  expect(Number.isInteger(result.sessionCount) && result.sessionCount >= 0, `${label}: real Session count`).toBe(true)
  return { agentCount: result.agentCount, sessionCount: result.sessionCount }
}

async function waitForToolPresence(
  host: SplitProcessHostHandle,
  sessionId: string,
  names: readonly string[],
  present: boolean,
  label: string,
): Promise<WorkEvent> {
  return await waitFor(label, async () => await probe(host, sessionId), result => {
    const toolNames = probeToolNames(result, sessionId, label)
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

function releaseBarrier(path: string): void {
  rmSync(path, { force: true })
  writeFileSync(path, 'release\n', { mode: 0o600, flag: 'wx' })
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
 * Prove every child this rejected admission actually spawned reached a real
 * kernel terminal. The unique attempt tag correlates the child-written proof
 * records; a still-live child must be owned by the Host (ppid) before its
 * captured identity may authorize the terminal wait. A `gone` observation is
 * the positive absence; an unverifiable or foreign identity is a failure, and
 * a self-written SIGTERM/stdin-close record is never accepted as the physical
 * terminal by itself.
 */
async function assertAttemptChildrenTerminal(
  proofPath: string,
  tag: string,
  hostPid: number,
  label: string,
): Promise<void> {
  const records = await waitFor(`${label}: child proof records`,
    () => readProof(proofPath).filter(line => line.tag === tag),
    lines => lines.length > 0, 120_000)
  const pids = [...new Set(records
    .map(line => Number(line.pid))
    .filter(pid => Number.isInteger(pid) && pid > 0))]
  expect(pids.length, `${label}: the attempt published at least one real child pid`).toBeGreaterThan(0)
  for (const pid of pids) {
    const deadline = Date.now() + 120_000
    let captured: KernelProcessIdentity | undefined
    for (;;) {
      const observed = readKernelProcess(pid)
      if (observed.kind === 'gone') break
      if (observed.kind === 'unknown') {
        if (Date.now() >= deadline) {
          throw new Error(`${label}: child ${pid} kernel observation stayed unverifiable (${observed.code})`)
        }
      } else {
        if (captured === undefined) {
          const identity = observed.identity
          if (identity.platform === 'win32') {
            throw new Error(`${label}: live child ${pid} has no verifiable parent fact on win32`)
          }
          if (identity.ppid !== hostPid) {
            throw new Error(`${label}: live child ${pid} is not owned by the Host `
              + `(ppid=${identity.ppid}, host=${hostPid})`)
          }
          captured = identity
        } else if (sameKernelProcess(captured, observed) === 'different') {
          break
        }
        if (Date.now() >= deadline) {
          throw new Error(`${label}: child ${pid} did not reach a kernel terminal within the bound; `
            + `last=${JSON.stringify(observed)}`)
        }
      }
      await sleep(25)
    }
  }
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

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: Record<string, any>) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: Record<string, any>) => String(block.text))
    .join('')
}

function userText(event: SessionEvent | undefined): string {
  return contentText(eventData(event).content)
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

async function waitForModelRecord(
  workRoot: string,
  sessionId: string,
  marker: string,
  nonce: string,
  label: string,
  afterTool = false,
): Promise<WorkEvent> {
  return await fixtureHelpers.waitForC1WorkEvent(workRoot, event => event.kind === 'b1-model-tools'
    && event.sessionId === sessionId && event.marker === marker && event.nonce === nonce
    && event.afterTool === afterTool, label, 180_000)
}

/** The real SDK tool start and its exact terminal attribution by call id. */
async function waitForTypedToolUpdate(
  view: SplitAcpViewClient,
  sessionId: string,
  callId: string,
  expectedStatus: 'completed' | 'failed',
  label: string,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    const updates = view.updates(sessionId).map(entry => entry.update)
    const start = updates.find(update => update.sessionUpdate === 'tool_call' && update.toolCallId === callId)
    const terminal = updates.find(update => update.sessionUpdate === 'tool_call_update'
      && update.toolCallId === callId && update.status === expectedStatus)
    if (start !== undefined && terminal !== undefined) return
    if (Date.now() - started >= 120_000) {
      throw new Error(`${label}: no matched typed tool_call/tool_call_update for call ${callId} (${expectedStatus}); `
        + `updates=${JSON.stringify(updates.filter(update =>
          update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'))}`)
    }
    await sleep(20)
  }
}

async function sendTuiPrompt(client: SplitProcessClient, text: string): Promise<void> {
  await client.submit(text)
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
  await client.waitForSurfaceStatus(record => record.sessionOpen === true
    && record.openSessionId === sessionId && record.surfaceMounted === true
    && record.transport === 'connected', `${label}: the TUI mounted the exact Session`)
  await waitForPromptTurn(scene, sessionId, 0, seedPrompt, `${label}: seed turn`)
  return { client, sessionId, workspace }
}

test('production stdio MCP admission isolates exact Agents and retires the lease on close with real child terminals', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  const views: SplitAcpViewClient[] = []
  const carriers: AcpCarrier[] = []
  const children: KernelProcessIdentity[] = []
  let primaryError: unknown
  const cleanupErrors: Error[] = []
  try {
    host = await scene.startHost({ scenario: 'acp-scoped-mcp-b1' })
    expect(host.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    expect(host.scopedMcpServerPath, 'the B1 Host exposes the real stdio fixture path').toBeTypeOf('string')
    const workRoot = host.workloadRoot
    expect(workRoot, 'the B1 Host exposes its workload root').toBeTypeOf('string')
    const proofPath = join(workRoot!, 'd-stdio-scoped-mcp.jsonl')
    const workspaceA = makeProjectRoot(join(scene.workDir, 'stdio-workspace-a'))
    const workspaceB = makeProjectRoot(join(scene.workDir, 'stdio-workspace-b'))
    const otherCwd = makeProjectRoot(join(scene.workDir, 'stdio-other-cwd'))
    const failureWorkspace = makeProjectRoot(join(scene.workDir, 'stdio-failure-workspace'))

    const statusBefore = await scene.hostStatus(host)
    const identityBefore = hostIdentity(statusBefore)
    const managerBefore = managerRow(statusBefore, 'initial')
    expect(await scene.hostStatus(host).then(status => hostIdentity(status)), 'the Host identity is stable before admission')
      .toEqual(identityBefore)
    peer = await enableAcp(scene)

    const openedMain = await openView(scene, host, 'stdio-main')
    views.push(openedMain.view)
    carriers.push(openedMain.carrier)
    expect(openedMain.initialized.agentCapabilities?.mcpCapabilities, 'the View advertises standard HTTP and not SSE')
      .toMatchObject({ http: true, sse: false })

    // ── A: production session/new mounts the exact Session Agent's stdio set.
    const nonceA = `d-stdio-a-${randomUUID().slice(0, 8)}`
    const createdA = await openedMain.view.request(acp.methods.agent.session.new, {
      cwd: workspaceA,
      mcpServers: [stdioDeclaration(host, { tag: 'd-stdio-a', proof: proofPath, nonce: nonceA })],
    })
    const sessionA = String(createdA.sessionId)
    expect(sessionA.length, 'A is a real created Host Session').toBeGreaterThan(0)
    const headerA = await scene.waitForHostSessionHeader(sessionA, 'A Session header')
    expect((headerA as Record<string, any>).cwd, 'A keeps its canonical workspace cwd').toBe(workspaceA)
    const probeA = await waitForToolPresence(host, sessionA, SCOPED_TOOLS, true, 'A scoped tools present')
    expect(probeA.agentId, 'A resolves the exact live Agent').toBe(sessionA)
    const childA = await realChildIdentity(proofPath, 'd-stdio-a', 'A mount')
    children.push(childA)
    const startA = proofOfTag(proofPath, 'server-start', 'd-stdio-a').find(line => Number(line.pid) === childA.pid)
    expect(startA?.cwd, 'the real MCP child runs in A canonical workspace').toBe(workspaceA)

    const beforeEcho = scene.sessionEvents(sessionA)?.length ?? 0
    const echoA = await openedMain.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: `B1_ECHO_A ${nonceA}` }],
    })
    expect(echoA.stopReason, 'A echo answers a real ACP stop reason').toBe('end_turn')
    await waitForPromptTurn(scene, sessionA, beforeEcho, `B1_ECHO_A ${nonceA}`, 'A echo')
    const echoEvents = (scene.sessionEvents(sessionA) ?? []).slice(beforeEcho)
    const echoCall = findToolCall(echoEvents, ECHO_TOOL)
    expect(echoCall, 'the real Agent Loop emitted the scoped echo tool/call').toBeDefined()
    const echoCallId = toolCallIdOf(echoCall)
    const echoResult = findToolResult(echoEvents, echoCallId)
    expect(echoResult, 'the real MCP tool/result was committed').toBeDefined()
    expect(eventData(echoResult).message?.isError, 'the echo tool result is a success').not.toBe(true)
    expect(toolResultText(echoResult), 'the real MCP child answered the exact nonce').toContain(`b0-echo:${nonceA}`)
    await waitForTypedToolUpdate(openedMain.view, sessionA, echoCallId, 'completed', 'A echo typed tool update')
    const modelA = await waitForModelRecord(workRoot!, sessionA, 'B1_ECHO_A', nonceA, 'A echo model')
    expect(modelA.hasEchoTool, 'A model input saw its scoped tool').toBe(true)
    const echoProof = await waitForProof(proofPath,
      line => line.kind === 'tools/call' && line.tag === 'd-stdio-a' && line.rawName === 'echo', 'A MCP echo call')
    expect(echoProof.nonceDigest, 'the real child received the exact echo nonce').toBe(digest16(nonceA))

    // ── A real MCP isError keeps its own settled turn.
    const nonceFail = `d-stdio-fail-${randomUUID().slice(0, 8)}`
    const beforeFail = scene.sessionEvents(sessionA)?.length ?? 0
    const failPrompt = await openedMain.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: `B1_FAIL_A ${nonceFail}` }],
    })
    expect(failPrompt.stopReason, 'the MCP isError turn still answers end_turn').toBe('end_turn')
    await waitForPromptTurn(scene, sessionA, beforeFail, `B1_FAIL_A ${nonceFail}`, 'A fail')
    const failEvents = (scene.sessionEvents(sessionA) ?? []).slice(beforeFail)
    const failCall = findToolCall(failEvents, FAIL_TOOL)
    const failCallId = toolCallIdOf(failCall)
    const failResult = findToolResult(failEvents, failCallId)
    expect(eventData(failResult).message?.isError, 'the MCP isError flag survives into the durable result').toBe(true)
    await waitForTypedToolUpdate(openedMain.view, sessionA, failCallId, 'failed', 'A fail typed tool update')
    const failModel = await waitForModelRecord(workRoot!, sessionA, 'B1_FAIL_A', nonceFail, 'A fail model')
    expect(failModel.hasFailTool, 'A model input saw its scoped fail tool').toBe(true)
    const failProof = await waitForProof(proofPath,
      line => line.kind === 'tools/call' && line.tag === 'd-stdio-a' && line.rawName === 'fail', 'A MCP fail call')
    expect(failProof.rpcId, 'the real child received this exact fail call').toBeDefined()

    // ── B: a different Agent never sees A's tool and never reaches A's child.
    const createdB = await openedMain.view.request(acp.methods.agent.session.new, {
      cwd: workspaceB,
      mcpServers: [],
    })
    const sessionB = String(createdB.sessionId)
    expect(sessionB).not.toBe(sessionA)
    const headerB = await scene.waitForHostSessionHeader(sessionB, 'B Session header')
    expect((headerB as Record<string, any>).cwd, 'B keeps its own canonical workspace cwd').toBe(workspaceB)
    const probeBBefore = await waitForToolPresence(host, sessionB, SCOPED_TOOLS, false, 'B has no scoped tools')
    expect(probeBBefore.agentId, 'B resolves its own exact live Agent').toBe(sessionB)
    const serverCallsBeforeB = serverCallCount(proofPath, 'd-stdio-a')
    const beforeB = scene.sessionEvents(sessionB)?.length ?? 0
    const nonceB = `d-stdio-b-${randomUUID().slice(0, 8)}`
    const echoB = await openedMain.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionB,
      prompt: [{ type: 'text', text: `B1_ECHO_B ${nonceB}` }],
    })
    expect(echoB.stopReason, 'B settles its own turn').toBe('end_turn')
    await waitForPromptTurn(scene, sessionB, beforeB, `B1_ECHO_B ${nonceB}`, 'B isolation turn')
    const bEvents = (scene.sessionEvents(sessionB) ?? []).slice(beforeB)
    const bCall = findToolCall(bEvents, ECHO_TOOL)
    expect(bCall, 'B really attempted the same public tool name').toBeDefined()
    const bCallId = toolCallIdOf(bCall)
    const bResult = findToolResult(bEvents, bCallId)
    expect(eventData(bResult).message?.isError, 'B same-name call is an error result').toBe(true)
    expect(toolResultCode(bResult), 'B same-name call is UNKNOWN_TOOL').toBe('UNKNOWN_TOOL')
    await waitForTypedToolUpdate(openedMain.view, sessionB, bCallId, 'failed', 'B unknown-tool typed update')
    expect(serverCallCount(proofPath, 'd-stdio-a'), 'B never reached A scoped child').toBe(serverCallsBeforeB)
    const bModel = await waitForModelRecord(workRoot!, sessionB, 'B1_ECHO_B', nonceB, 'B model')
    expect(bModel.hasEchoTool, 'B model input never carried A scoped tool').toBe(false)

    // ── Close A: child terminal and exact tool absence; B survives the close.
    expect(await openedMain.view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'A close detaches with a real terminal').toEqual({})
    await waitForChildTerminal(childA, 'A child terminal after close')
    await waitForToolPresence(host, sessionA, SCOPED_TOOLS, false, 'A scoped tools absent after close')
    const plainNonceB = `d-stdio-plain-b-${randomUUID().slice(0, 8)}`
    const beforePlainB = scene.sessionEvents(sessionB)?.length ?? 0
    const plainB = await openedMain.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionB,
      prompt: [{ type: 'text', text: `B1_PLAIN_A ${plainNonceB}` }],
    })
    expect(plainB.stopReason, 'B still works on the same physical ACP connection').toBe('end_turn')
    await waitForPromptTurn(scene, sessionB, beforePlainB, `B1_PLAIN_A ${plainNonceB}`, 'B plain turn')
    expect((scene.sessionEvents(sessionB) ?? []).slice(beforePlainB)
      .some(event => event.type === 'assistant/message'), 'B plain turn produced a real answer').toBe(true)
    expect(await openedMain.view.request(acp.methods.agent.session.close, { sessionId: sessionB }),
      'B close detaches').toEqual({})
    await waitForToolPresence(host, sessionB, SCOPED_TOOLS, false, 'B still has no scoped tools')

    // ── TUI A': the original Session workspace owns the child even when the
    //    request cwd differs.
    const seedNonceA = `d-stdio-seed-a-${randomUUID().slice(0, 8)}`
    const aPrime = await seedTui(scene, 'd-stdio-tui-a', `B1_PLAIN_A ${seedNonceA}`)
    const openedPrime = await openView(scene, host, 'stdio-prime')
    views.push(openedPrime.view)
    carriers.push(openedPrime.carrier)
    const primeNonce = `d-stdio-prime-${randomUUID().slice(0, 8)}`
    await attachWhenAttachable(openedPrime.view, acp.methods.agent.session.resume, {
      sessionId: aPrime.sessionId,
      cwd: otherCwd,
      mcpServers: [stdioDeclaration(host, { tag: 'd-stdio-prime', proof: proofPath, nonce: primeNonce })],
    }, 'A prime resume')
    const childPrime = await realChildIdentity(proofPath, 'd-stdio-prime', 'A prime mount')
    children.push(childPrime)
    expect(proofOfTag(proofPath, 'server-start', 'd-stdio-prime').find(line => Number(line.pid) === childPrime.pid)?.cwd,
      'resume starts the child in the ORIGINAL TUI Session cwd').toBe(aPrime.workspace)
    await waitForToolPresence(host, aPrime.sessionId, SCOPED_TOOLS, true, 'A prime scoped tools present')
    const beforePrimeEcho = scene.sessionEvents(aPrime.sessionId)?.length ?? 0
    const primeEcho = await openedPrime.view.request(acp.methods.agent.session.prompt, {
      sessionId: aPrime.sessionId,
      prompt: [{ type: 'text', text: `B1_ECHO_A ${primeNonce}` }],
    })
    expect(primeEcho.stopReason, 'A prime echo answers end_turn').toBe('end_turn')
    await waitForPromptTurn(scene, aPrime.sessionId, beforePrimeEcho, `B1_ECHO_A ${primeNonce}`, 'A prime echo')
    const primeEvents = (scene.sessionEvents(aPrime.sessionId) ?? []).slice(beforePrimeEcho)
    const primeCall = findToolCall(primeEvents, ECHO_TOOL)
    expect(primeCall, 'A prime emitted the real scoped echo tool/call').toBeDefined()
    const primeCallId = toolCallIdOf(primeCall)
    const primeResult = findToolResult(primeEvents, primeCallId)
    expect(toolResultText(primeResult), 'A prime echo returned the exact nonce').toContain(`b0-echo:${primeNonce}`)
    await waitForTypedToolUpdate(openedPrime.view, aPrime.sessionId, primeCallId, 'completed', 'A prime typed tool update')
    const primeModel = await waitForModelRecord(workRoot!, aPrime.sessionId, 'B1_ECHO_A', primeNonce, 'A prime echo model')
    expect(primeModel.hasEchoTool, 'A prime model input saw its scoped tool').toBe(true)
    await waitForProof(proofPath,
      line => line.kind === 'tools/call' && line.tag === 'd-stdio-prime' && line.nonceDigest === digest16(primeNonce),
      'A prime echo call')

    // ── One after-mount global shadow: the scoped definition wins for A' while
    //    a different Agent executes the real global body.
    const shadow = await control(host, 'global-shadow', { sessionId: aPrime.sessionId })
    expect(shadow.ok, 'the deliberate global shadow tool was installed').toBe(true)
    const scopedShadowNonce = `d-stdio-shadow-a-${randomUUID().slice(0, 8)}`
    const shadowCallsBefore = serverCallCount(proofPath, 'd-stdio-prime')
    const beforeShadowA = scene.sessionEvents(aPrime.sessionId)?.length ?? 0
    await openedPrime.view.request(acp.methods.agent.session.prompt, {
      sessionId: aPrime.sessionId,
      prompt: [{ type: 'text', text: `B1_ECHO_A ${scopedShadowNonce}` }],
    })
    await waitForPromptTurn(scene, aPrime.sessionId, beforeShadowA,
      `B1_ECHO_A ${scopedShadowNonce}`, 'A prime shadow')
    const shadowEvents = (scene.sessionEvents(aPrime.sessionId) ?? []).slice(beforeShadowA)
    const shadowCall = findToolCall(shadowEvents, ECHO_TOOL)
    const shadowCallId = toolCallIdOf(shadowCall)
    const shadowResult = findToolResult(shadowEvents, shadowCallId)
    expect(toolResultText(shadowResult), 'A prime still executes its scoped child under the global shadow')
      .toContain(`b0-echo:${scopedShadowNonce}`)
    expect(toolResultText(shadowResult), 'A prime never executes the global body').not.toContain(GLOBAL_MARKER)
    await waitForTypedToolUpdate(openedPrime.view, aPrime.sessionId, shadowCallId, 'completed', 'A prime shadow typed update')
    const shadowModel = await waitForModelRecord(workRoot!, aPrime.sessionId, 'B1_ECHO_A', scopedShadowNonce,
      'A prime shadow model')
    expect(shadowModel.hasEchoTool, 'A prime model input kept the scoped tool').toBe(true)
    expect(serverCallCount(proofPath, 'd-stdio-prime'), 'A prime scoped child received the shadowed call')
      .toBeGreaterThan(shadowCallsBefore)

    const globalSession = await attachWhenAttachable(openedPrime.view, acp.methods.agent.session.resume, {
      sessionId: sessionB,
      cwd: workspaceB,
      mcpServers: [],
    }, 'B global shadow resume')
    expect(globalSession.sessionId === undefined || globalSession.sessionId === sessionB).toBe(true)
    await waitForToolPresence(host, sessionB, [ECHO_TOOL], true, 'B sees the global shadow tool')
    const globalNonce = `d-stdio-global-b-${randomUUID().slice(0, 8)}`
    const scopedCallsBeforeGlobalB = serverCallCount(proofPath, 'd-stdio-prime')
    const beforeGlobalB = scene.sessionEvents(sessionB)?.length ?? 0
    const globalB = await openedPrime.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionB,
      prompt: [{ type: 'text', text: `B1_ECHO_B ${globalNonce}` }],
    })
    expect(globalB.stopReason, 'B global turn settles').toBe('end_turn')
    await waitForPromptTurn(scene, sessionB, beforeGlobalB, `B1_ECHO_B ${globalNonce}`, 'B global shadow turn')
    const globalEvents = (scene.sessionEvents(sessionB) ?? []).slice(beforeGlobalB)
    const globalCall = findToolCall(globalEvents, ECHO_TOOL)
    const globalCallId = toolCallIdOf(globalCall)
    const globalResult = findToolResult(globalEvents, globalCallId)
    expect(toolResultText(globalResult), 'B executes the real global tool body').toContain(GLOBAL_MARKER)
    await waitForTypedToolUpdate(openedPrime.view, sessionB, globalCallId, 'completed', 'B global typed update')
    const globalModel = await waitForModelRecord(workRoot!, sessionB, 'B1_ECHO_B', globalNonce, 'B global model')
    expect(globalModel.hasEchoTool, 'B model input saw the global shadow tool').toBe(true)
    expect(serverCallCount(proofPath, 'd-stdio-prime'), 'B global call never reached A prime scoped child')
      .toBe(scopedCallsBeforeGlobalB)

    const cleared = await control(host, 'clear-global-shadow')
    expect(cleared.ok, 'the global shadow tool was removed').toBe(true)
    await waitForToolPresence(host, sessionB, [ECHO_TOOL], false, 'B shadow tool absent after clear')
    const afterClearNonce = `d-stdio-after-clear-${randomUUID().slice(0, 8)}`
    const beforeAfterClear = scene.sessionEvents(sessionB)?.length ?? 0
    await openedPrime.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionB,
      prompt: [{ type: 'text', text: `B1_ECHO_B ${afterClearNonce}` }],
    })
    await waitForPromptTurn(scene, sessionB, beforeAfterClear, `B1_ECHO_B ${afterClearNonce}`, 'B after-clear turn')
    const afterClearEvents = (scene.sessionEvents(sessionB) ?? []).slice(beforeAfterClear)
    const afterClearCall = findToolCall(afterClearEvents, ECHO_TOOL)
    const afterClearCallId = toolCallIdOf(afterClearCall)
    const afterClearResult = findToolResult(afterClearEvents, afterClearCallId)
    expect(toolResultCode(afterClearResult), 'B is back to UNKNOWN_TOOL after the global clear').toBe('UNKNOWN_TOOL')
    await waitForTypedToolUpdate(openedPrime.view, sessionB, afterClearCallId, 'failed', 'B after-clear typed update')
    const afterClearModel = await waitForModelRecord(workRoot!, sessionB, 'B1_ECHO_B', afterClearNonce,
      'B after-clear model')
    expect(afterClearModel.hasEchoTool, 'B model input no longer carried the global shadow').toBe(false)
    expect(serverCallCount(proofPath, 'd-stdio-prime'), 'B never reached A prime scoped child')
      .toBe(scopedCallsBeforeGlobalB)
    const primeProbe = await probe(host, aPrime.sessionId)
    expect(probeToolNames(primeProbe, aPrime.sessionId, 'A prime probe'), 'A prime still owns its scoped tool')
      .toContain(ECHO_TOOL)

    // ── Close A' after the global clear: no scoped residual is left behind.
    expect(await openedPrime.view.request(acp.methods.agent.session.close, { sessionId: aPrime.sessionId }),
      'A prime close detaches').toEqual({})
    await waitForChildTerminal(childPrime, 'A prime child terminal')
    await waitForToolPresence(host, aPrime.sessionId, SCOPED_TOOLS, false, 'A prime scoped tools absent')
    expect(await openedPrime.view.request(acp.methods.agent.session.close, { sessionId: sessionB }),
      'B shadow view closes').toEqual({})
    await openedPrime.view.close()
    await openedPrime.carrier.close()

    // ── A same-name GLOBAL tool refuses a later scoped admission on an Agent
    //    with no scoped lease, without killing the pre-existing tool.
    const openedConflict = await openView(scene, host, 'stdio-conflict')
    views.push(openedConflict.view)
    carriers.push(openedConflict.carrier)
    const shadowAgain = await control(host, 'global-shadow', { sessionId: sessionB })
    expect(shadowAgain.ok, 'the global shadow was installed again').toBe(true)
    const conflictNonce = `d-stdio-conflict-${randomUUID().slice(0, 8)}`
    const conflict = await expectAcpFailure(
      openedConflict.view.request(acp.methods.agent.session.resume, {
        sessionId: sessionB,
        cwd: workspaceB,
        mcpServers: [stdioDeclaration(host, { tag: 'd-stdio-conflict', proof: proofPath, nonce: conflictNonce })],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_MCP_NAME_CONFLICT' },
      'global-shadow scoped admission',
    )
    expect(conflict.data?.sessionId, 'the refused admission names the existing Session').toBe(sessionB)
    // Every child this rejected admission actually spawned must reach a real
    // kernel terminal before the global-tool reattach is credited.
    await assertAttemptChildrenTerminal(proofPath, 'd-stdio-conflict', identityBefore.hostPid, 'conflict rollback')
    // The refused mount owns no View; a fresh attachment on the same Session
    // proves the pre-existing global tool is still executable.
    const conflictReattach = await attachWhenAttachable(openedConflict.view, acp.methods.agent.session.resume, {
      sessionId: sessionB,
      cwd: workspaceB,
      mcpServers: [],
    }, 'B conflict reattach')
    expect(conflictReattach.sessionId === undefined || conflictReattach.sessionId === sessionB).toBe(true)
    const globalOnlyNonce = `d-stdio-global-only-${randomUUID().slice(0, 8)}`
    const beforeGlobalOnly = scene.sessionEvents(sessionB)?.length ?? 0
    await openedConflict.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionB,
      prompt: [{ type: 'text', text: `B1_ECHO_B ${globalOnlyNonce}` }],
    })
    await scene.waitForSessionEvent(sessionB, beforeGlobalOnly,
      event => event.type === 'turn/end', 'B global-only turn/end')
    const globalOnlyEvents = (scene.sessionEvents(sessionB) ?? []).slice(beforeGlobalOnly)
    const globalOnlyCall = findToolCall(globalOnlyEvents, ECHO_TOOL)
    const globalOnlyResult = findToolResult(globalOnlyEvents, toolCallIdOf(globalOnlyCall))
    expect(toolResultText(globalOnlyResult), 'the pre-existing global tool is still executable').toContain(GLOBAL_MARKER)
    const clearedAgain = await control(host, 'clear-global-shadow')
    expect(clearedAgain.ok, 'the global shadow was cleared after the conflict').toBe(true)
    const conflictProbe = await waitForToolPresence(host, sessionB, SCOPED_TOOLS, false,
      'the cleared global leaves no scoped tool while the Agent stays live')
    expect(conflictProbe.agentId, 'the conflict never replaced the live Agent').toBe(sessionB)
    expect(await openedConflict.view.request(acp.methods.agent.session.close, { sessionId: sessionB }),
      'B conflict view closes').toEqual({})

    // ── M06's surviving class: invalid declaration creates nothing; a created
    //    Session whose real boot fails keeps its authoritative identity.
    const countsBeforeInvalid = probeCounts(await control(host, 'probe'), 'invalid declaration before')
    const startsBeforeInvalid = readProof(proofPath).filter(line => line.kind === 'server-start').length
    await expectAcpFailure(
      openedConflict.view.request(acp.methods.agent.session.new, {
        cwd: failureWorkspace,
        mcpServers: [{ name: 'relative', command: 'relative-binary', args: [], env: [] }],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_MCP_INVALID_DECLARATION' },
      'relative command declaration',
    )
    const countsAfterInvalid = probeCounts(await control(host, 'probe'), 'invalid declaration after')
    expect(countsAfterInvalid.sessionCount, 'invalid declaration created no Session').toBe(countsBeforeInvalid.sessionCount)
    expect(countsAfterInvalid.agentCount, 'invalid declaration created no Agent').toBe(countsBeforeInvalid.agentCount)
    expect(readProof(proofPath).filter(line => line.kind === 'server-start').length,
      'invalid declaration spawned no stdio child').toBe(startsBeforeInvalid)

    const bootNonce = `d-stdio-boot-${randomUUID().slice(0, 8)}`
    const bootFailure = await expectAcpFailure(
      openedConflict.view.request(acp.methods.agent.session.new, {
        cwd: failureWorkspace,
        mcpServers: [stdioDeclaration(host, {
          tag: 'd-stdio-boot',
          proof: proofPath,
          nonce: bootNonce,
          extraEnv: [{ name: 'B0_BOOT_FAIL', value: '1' }],
        })],
      }),
      { rpcCode: -32603, dataCode: 'LOCAL_ACP_MCP_START_FAILED' },
      'real boot-fail child',
    )
    const failedSession = String(bootFailure.data?.sessionId ?? '')
    expect(failedSession.length, 'the post-create MCP failure keeps the authoritative created Session id').toBeGreaterThan(0)
    // The fixture child exits before the MCP handshake, so it cannot publish a
    // kernel identity; its own `server-boot-fail` record plus the production
    // START_FAILED, counts and exact tool absence are the rollback proof.
    await waitFor('real boot-fail proof',
      () => proofOfTag(proofPath, 'server-boot-fail', 'd-stdio-boot'),
      lines => lines.length > 0, 120_000)
    await assertAttemptChildrenTerminal(proofPath, 'd-stdio-boot', identityBefore.hostPid, 'boot-fail rollback')
    const countsAfterBoot = probeCounts(await control(host, 'probe'), 'boot-fail after')
    expect(countsAfterBoot.sessionCount, 'the failed admission created exactly one real Session')
      .toBe(countsBeforeInvalid.sessionCount + 1)
    const failedProbe = await probe(host, failedSession)
    expect(failedProbe.agentId, 'the failed Session still names its authoritative live Agent').toBe(failedSession)
    const failedTools = Array.isArray(failedProbe.toolNames) ? failedProbe.toolNames as string[] : []
    expect(SCOPED_TOOLS.some(name => failedTools.includes(name)), 'the boot-fail child left no scoped tool').toBe(false)

    const recovered = await attachWhenAttachable(openedConflict.view, acp.methods.agent.session.resume, {
      sessionId: failedSession,
      cwd: failureWorkspace,
      mcpServers: [],
    }, 'failed Session reborrow')
    expect(recovered.sessionId === undefined || recovered.sessionId === failedSession).toBe(true)
    const recoveryNonce = `d-stdio-recovery-${randomUUID().slice(0, 8)}`
    const beforeRecovery = scene.sessionEvents(failedSession)?.length ?? 0
    const recovery = await openedConflict.view.request(acp.methods.agent.session.prompt, {
      sessionId: failedSession,
      prompt: [{ type: 'text', text: `B1_PLAIN_A ${recoveryNonce}` }],
    })
    expect(recovery.stopReason, 'the recovered Session runs a real plain turn').toBe('end_turn')
    await waitForPromptTurn(scene, failedSession, beforeRecovery, `B1_PLAIN_A ${recoveryNonce}`, 'recovered Session turn')
    expect(await openedConflict.view.request(acp.methods.agent.session.close, { sessionId: failedSession }),
      'the recovered Session closes').toEqual({})
    await openedConflict.view.close()
    await openedConflict.carrier.close()

    // ── Final: every owned real resource is terminal, the Host and the global
    //    manager owner were never replaced, and the peer still works.
    await openedMain.view.close()
    await openedMain.carrier.close()
    expect(await scene.acpAccess(peer), 'the peer still reads the enabled listener').toMatchObject({
      ok: true,
      status: 'enabled',
    })
    const statusAfter = await scene.hostStatus(host)
    expect(hostIdentity(statusAfter), 'the real Host identity survives every admission').toEqual(identityBefore)
    expect(managerRow(statusAfter, 'final').fiberUid, 'the official mcp-manager row was not replaced').toBe(managerBefore.fiberUid)
    for (const child of children) await waitForChildTerminal(child, 'owned child terminal')
    for (const carrier of carriers) {
      const terminal = await carrier.waitTerminal(30_000)
      expect(terminal.kind === 'socket-close' || terminal.kind === 'exit', 'the owned carrier reached a real terminal').toBe(true)
    }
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
    primaryError === undefined ? 'ACP-D stdio case cleanup failed' : 'ACP-D stdio case and cleanup failed',
  )
})

test('production stdio MCP lease defers retirement behind live TUI work and settles busy, startup and EOF boundaries', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  const views: SplitAcpViewClient[] = []
  const carriers: AcpCarrier[] = []
  const children: KernelProcessIdentity[] = []
  let primaryError: unknown
  const cleanupErrors: Error[] = []
  let ownedPrompt: Tracked<Record<string, any>> | undefined
  let ownedClose: Tracked<Record<string, any>> | undefined
  let hangPending: Tracked<Record<string, any>> | undefined
  try {
    host = await scene.startHost({ scenario: 'acp-scoped-mcp-b1' })
    expect(host.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    const workRoot = host.workloadRoot
    expect(workRoot, 'the B1 Host exposes its workload root').toBeTypeOf('string')
    const proofPath = join(workRoot!, 'd-stdio-retirement-scoped-mcp.jsonl')
    const holdArm = join(workRoot!, 'd-stdio-hold.arm')
    const holdRelease = join(workRoot!, 'd-stdio-hold.release')
    expect(host.holdReleasePath, 'the B1 Host exposes its real long-turn barrier').toBeTypeOf('string')
    const statusBefore = await scene.hostStatus(host)
    const identityBefore = hostIdentity(statusBefore)
    const managerBefore = managerRow(statusBefore, 'initial')
    peer = await enableAcp(scene)

    const seedA = await seedTui(scene, 'd-retire-tui-a', `B1_PLAIN_A ${randomUUID().slice(0, 8)}`)
    const seedB = await seedTui(scene, 'd-retire-tui-b', `B1_PLAIN_A ${randomUUID().slice(0, 8)}`)
    const sessionA = seedA.sessionId
    const sessionB = seedB.sessionId
    const workspaceA = seedA.workspace
    const workspaceB = seedB.workspace
    expect(sessionA).not.toBe(sessionB)
    const openedMain = await openView(scene, host, 'retire-main')
    views.push(openedMain.view)
    carriers.push(openedMain.carrier)

    // ── A real idle Agent mounts the production stdio lease.
    const leaseNonce = `d-retire-lease-${randomUUID().slice(0, 8)}`
    const resumeA = await attachWhenAttachable(openedMain.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [stdioDeclaration(host, {
        tag: 'd-retire-lease',
        proof: proofPath,
        nonce: leaseNonce,
        holdArm,
        holdRelease,
      })],
    }, 'A lease resume')
    expect(resumeA.sessionId === undefined || resumeA.sessionId === sessionA).toBe(true)
    await waitForScoped(host, sessionA, true, 'A scoped lease tools present')
    const leaseChild = await realChildIdentity(proofPath, 'd-retire-lease', 'A lease mount')
    children.push(leaseChild)

    // ── A running TUI Agent refuses the scoped mount without starting a child
    //    and without queuing a second mount; after its real terminal the same
    //    connection admits the lease.
    const busyNonce = `d-retire-busy-${randomUUID().slice(0, 8)}`
    const beforeLongB = scene.sessionEvents(sessionB)?.length ?? 0
    await sendTuiPrompt(seedB.client, `B1_HOLD_B ${busyNonce}`)
    await fixtureHelpers.waitForC1WorkEvent(workRoot!,
      event => event.kind === 'b1-long-turn-held' && event.sessionId === sessionB && event.nonce === busyNonce,
      'B real long turn held')
    const busy = await expectAcpFailure(
      openedMain.view.request(acp.methods.agent.session.resume, {
        sessionId: sessionB,
        cwd: workspaceB,
        mcpServers: [stdioDeclaration(host, { tag: 'd-retire-busy', proof: proofPath, nonce: busyNonce })],
      }),
      { rpcCode: -32045, dataCode: 'LOCAL_ACP_MCP_AGENT_BUSY' },
      'busy scoped mount',
    )
    expect(busy.data?.sessionId, 'the busy refusal names the real running Session').toBe(sessionB)
    expect(proofOfTag(proofPath, 'server-start', 'd-retire-busy'), 'the busy attempt started no MCP child').toHaveLength(0)
    releaseBarrier(host.holdReleasePath!)
    const longTurn = await waitForPromptTurn(scene, sessionB, beforeLongB, `B1_HOLD_B ${busyNonce}`, 'B long turn')
    expect(eventData(longTurn.end).reason?.kind, 'B long turn completed normally').toBe('completed')
    const retryNonce = `d-retire-busy-retry-${randomUUID().slice(0, 8)}`
    await attachWhenAttachable(openedMain.view, acp.methods.agent.session.resume, {
      sessionId: sessionB,
      cwd: workspaceB,
      mcpServers: [stdioDeclaration(host, { tag: 'd-retire-busy-retry', proof: proofPath, nonce: retryNonce })],
    }, 'B busy retry resume')
    await waitForScoped(host, sessionB, true, 'B retry scoped tools present')
    expect(proofOfTag(proofPath, 'server-start', 'd-retire-busy'), 'the earlier busy attempt never queued a child later')
      .toHaveLength(0)
    const retryChild = await realChildIdentity(proofPath, 'd-retire-busy-retry', 'B retry mount')
    children.push(retryChild)
    expect(await openedMain.view.request(acp.methods.agent.session.close, { sessionId: sessionB }),
      'B retry lease closes').toEqual({})
    await waitForChildTerminal(retryChild, 'B retry child terminal')
    await waitForScoped(host, sessionB, false, 'B retry scoped tools absent')

    // ── Close while a TUI tool is in flight detaches only; the claim stays
    //    fenced and the real child must survive until the TUI terminal.
    rmSync(holdArm, { force: true })
    rmSync(holdRelease, { force: true })
    writeFileSync(holdArm, 'armed\n', { mode: 0o600 })
    const holdNonce = `d-retire-hold-${randomUUID().slice(0, 8)}`
    const beforeHold = scene.sessionEvents(sessionA)?.length ?? 0
    await sendTuiPrompt(seedA.client, `B1_HOLD_A ${holdNonce}`)
    const holdCall = await scene.waitForSessionEvent(sessionA, beforeHold,
      event => event.type === 'tool/call' && eventData(event).name === HOLD_TOOL, 'A durable TUI hold tool/call')
    const holdCallId = toolCallIdOf(holdCall)
    await waitForProof(proofPath,
      line => line.kind === 'hold-armed' && line.tag === 'd-retire-lease', 'A real child hold armed')
    expect(findToolResult((scene.sessionEvents(sessionA) ?? []).slice(beforeHold), holdCallId),
      'the held TUI tool is still pending before close').toBeUndefined()
    expect(await openedMain.view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'close with a live TUI tool detaches with a real terminal').toEqual({})
    expect(sameKernelProcess(leaseChild, readKernelProcess(leaseChild.pid)), 'close must not kill the live MCP child')
      .toBe('same')
    await waitForScoped(host, sessionA, true, 'A scoped tools stay visible while the TUI tool is live')

    // Same connection and another connection both see the still-fenced claim.
    await expectAcpFailure(
      openedMain.view.request(acp.methods.agent.session.resume, {
        sessionId: sessionA,
        cwd: workspaceA,
        mcpServers: [],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_VIEW_BUSY' },
      'same-connection reattach while retiring',
    )
    const openedOther = await openView(scene, host, 'retire-other')
    views.push(openedOther.view)
    carriers.push(openedOther.carrier)
    await expectAcpFailure(
      openedOther.view.request(acp.methods.agent.session.resume, {
        sessionId: sessionA,
        cwd: workspaceA,
        mcpServers: [],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_VIEW_ALREADY_ATTACHED' },
      'another connection while retiring',
    )
    await openedOther.view.close()
    await openedOther.carrier.close()

    // The sibling TUI Agent keeps working as an independent peer.
    const peerNonce = `d-retire-peer-${randomUUID().slice(0, 8)}`
    const beforePeer = scene.sessionEvents(sessionB)?.length ?? 0
    await sendTuiPrompt(seedB.client, `B1_PLAIN_A ${peerNonce}`)
    const peerTurn = await waitForPromptTurn(scene, sessionB, beforePeer, `B1_PLAIN_A ${peerNonce}`, 'B sibling plain turn')
    expect(eventData(peerTurn.end).reason?.kind, 'B sibling turn completed').toBe('completed')
    expect((scene.sessionEvents(sessionB) ?? []).slice(beforePeer)
      .some(event => event.type === 'assistant/message'), 'the sibling TUI turn produced a real answer').toBe(true)

    // Release the real child hold; the deferred lease retires at the exact
    // durable TUI terminal.
    releaseBarrier(holdRelease)
    const holdResult = await scene.waitForSessionEvent(sessionA, beforeHold,
      event => event.type === 'tool/result' && toolResultCallIdOf(event) === holdCallId, 'A held TUI tool/result')
    expect(toolResultText(holdResult), 'the held TUI result carries its exact nonce').toContain(`b0-hold:${holdNonce}`)
    const heldTurn = await waitForPromptTurn(scene, sessionA, beforeHold, `B1_HOLD_A ${holdNonce}`, 'A held TUI turn')
    expect(eventData(heldTurn.end).reason?.kind, 'A held TUI turn completed normally').toBe('completed')
    await waitForChildTerminal(leaseChild, 'A deferred lease child terminal')
    await waitForScoped(host, sessionA, false, 'A scoped tools absent after deferred retirement')
    const afterHoldNonce = `d-retire-after-hold-${randomUUID().slice(0, 8)}`
    const beforeAfterHold = scene.sessionEvents(sessionA)?.length ?? 0
    await sendTuiPrompt(seedA.client, `B1_PLAIN_A ${afterHoldNonce}`)
    const afterHoldTurn = await waitForPromptTurn(scene, sessionA, beforeAfterHold, `B1_PLAIN_A ${afterHoldNonce}`,
      'A TUI plain turn')
    expect(eventData(afterHoldTurn.end).reason?.kind, 'A TUI plain turn completed').toBe('completed')
    const reborrow = await openView(scene, host, 'retire-reborrow')
    views.push(reborrow.view)
    carriers.push(reborrow.carrier)
    await attachWhenAttachable(reborrow.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [],
    }, 'A fresh reborrow')
    expect(await reborrow.view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'A fresh reborrow closes').toEqual({})
    await reborrow.view.close()
    await reborrow.carrier.close()

    // ── Same Session, ACP-owned held prompt: close cancels the exact owned
    //    turn, answers a legal settlement and retires the same lease.
    const ownedNonce = `d-retire-owned-${randomUUID().slice(0, 8)}`
    await attachWhenAttachable(openedMain.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [stdioDeclaration(host, {
        tag: 'd-retire-owned',
        proof: proofPath,
        nonce: ownedNonce,
        holdArm,
        holdRelease,
      })],
    }, 'A owned lease resume')
    await waitForScoped(host, sessionA, true, 'A owned lease tools present')
    const ownedChild = await realChildIdentity(proofPath, 'd-retire-owned', 'A owned mount')
    children.push(ownedChild)
    rmSync(holdArm, { force: true })
    rmSync(holdRelease, { force: true })
    writeFileSync(holdArm, 'armed\n', { mode: 0o600 })
    const beforeOwned = scene.sessionEvents(sessionA)?.length ?? 0
    const ownedPromptText = `B1_HOLD_A ${ownedNonce}`
    ownedPrompt = track(openedMain.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: ownedPromptText }],
    }))
    await scene.waitForSessionEvent(sessionA, beforeOwned,
      event => event.type === 'tool/call' && eventData(event).name === HOLD_TOOL, 'ACP-owned hold tool/call')
    await waitForProof(proofPath,
      line => line.kind === 'hold-armed' && line.tag === 'd-retire-owned', 'ACP-owned child hold armed')
    expect(ownedPrompt.settled(), 'the ACP-owned request is still unsettled before close').toBe(false)
    // Same-carrier dispatch cut: the later list response proves the close was
    // written to the carrier while the held tool was still live.
    ownedClose = track(openedMain.view.request(acp.methods.agent.session.close, { sessionId: sessionA }))
    const closeCut = await openedMain.view.request(acp.methods.agent.session.list, {})
    expect(closeCut, 'the close handler was entered before the later list response').toBeTypeOf('object')
    releaseBarrier(holdRelease)
    const ownedOutcome = await ownedPrompt.pending
    if (!ownedOutcome.ok) throw ownedOutcome.error
    const ownedTurn = await waitForPromptTurn(scene, sessionA, beforeOwned, ownedPromptText, 'ACP-owned turn')
    expect(['end_turn', 'cancelled'], 'the closed ACP prompt answered its legal settlement')
      .toContain(ownedOutcome.value.stopReason)
    const ownedCloseOutcome = await ownedClose.pending
    expect(ownedCloseOutcome.ok, 'the ACP-owned close settles successfully').toBe(true)
    if (!ownedCloseOutcome.ok) throw ownedCloseOutcome.error
    expect(ownedCloseOutcome.value, 'the ACP-owned close returns a real detach').toEqual({})
    expect(typeof eventData(ownedTurn.end).reason?.kind, 'the owned turn terminal carries a real reason').toBe('string')
    await waitForChildTerminal(ownedChild, 'ACP-owned child terminal')
    await waitForScoped(host, sessionA, false, 'ACP-owned scoped tools absent')
    const beforeOwnedAfter = scene.sessionEvents(sessionA)?.length ?? 0
    const ownedAfterNonce = `d-retire-owned-after-${randomUUID().slice(0, 8)}`
    await sendTuiPrompt(seedA.client, `B1_PLAIN_A ${ownedAfterNonce}`)
    const ownedAfterTurn = await waitForPromptTurn(scene, sessionA, beforeOwnedAfter,
      `B1_PLAIN_A ${ownedAfterNonce}`, 'A TUI after owned close')
    expect(eventData(ownedAfterTurn.end).reason?.kind, 'A TUI after owned close completed').toBe('completed')
    await openedMain.view.close()
    await openedMain.carrier.close()

    // ── A pending startup child is cancelled by the physical carrier EOF, not
    //    by the independent startup timeout; the same Agent is reborrowable.
    const openedHang = await openView(scene, host, 'retire-hang')
    views.push(openedHang.view)
    carriers.push(openedHang.carrier)
    const hangNonce = `d-retire-hang-${randomUUID().slice(0, 8)}`
    const requestDispatchAt = Date.now()
    hangPending = track(attachWhenAttachable(openedHang.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [stdioDeclaration(host, {
        tag: 'd-retire-hang',
        proof: proofPath,
        nonce: hangNonce,
        hangStartup: true,
      })],
    }, 'A hang resume'))
    const hangChild = await childIdentityOfKind(proofPath, 'startup-hang', 'd-retire-hang', 'real pending startup')
    children.push(hangChild)
    expect(hangPending.settled(), 'the pending startup request is still unsettled after the live hang witness').toBe(false)
    await waitForScoped(host, sessionA, false, 'the pending startup published no tool')
    expect(hangPending.settled(), 'the pending startup request is still unsettled immediately before EOF').toBe(false)
    const hangCarrierTerminal = track(openedHang.carrier.waitTerminal(30_000))
    await openedHang.carrier.close()
    const hangOutcome = await hangPending.pending
    expect(hangOutcome.ok, 'the physical EOF rejects the pending SDK request').toBe(false)
    if (!hangOutcome.ok) {
      const failure = hangOutcome.error as AcpFailure
      expect(failure.data?.code, 'the EOF rejection is not a classified START_FAILED result')
        .not.toBe('LOCAL_ACP_MCP_START_FAILED')
    }
    const hangTerminal = await hangCarrierTerminal.pending
    expect(hangTerminal.ok, 'the physical EOF carrier reached a real terminal').toBe(true)
    await waitForChildTerminal(hangChild, 'pending startup child terminal after EOF')
    expect(Date.now() - requestDispatchAt, 'the EOF cancellation settles before the independent 20s startup budget')
      .toBeLessThan(20_000)
    await waitForScoped(host, sessionA, false, 'hang startup left no scoped tool')
    const openedAfterHang = await openView(scene, host, 'retire-after-hang')
    views.push(openedAfterHang.view)
    carriers.push(openedAfterHang.carrier)
    await attachWhenAttachable(openedAfterHang.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [],
    }, 'A reborrow after hang EOF')
    const afterHangNonce = `d-retire-after-hang-${randomUUID().slice(0, 8)}`
    const beforeAfterHang = scene.sessionEvents(sessionA)?.length ?? 0
    const afterHang = await openedAfterHang.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: `B1_PLAIN_A ${afterHangNonce}` }],
    })
    expect(afterHang.stopReason, 'the same Agent runs a real plain turn after the EOF cancellation').toBe('end_turn')
    await waitForPromptTurn(scene, sessionA, beforeAfterHang, `B1_PLAIN_A ${afterHangNonce}`,
      'A plain turn after hang EOF')
    expect(await openedAfterHang.view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'the post-hang view closes').toEqual({})
    await openedAfterHang.view.close()
    await openedAfterHang.carrier.close()

    // ── A live leased production child retires on physical EOF (not close).
    const openedEof = await openView(scene, host, 'retire-eof')
    views.push(openedEof.view)
    carriers.push(openedEof.carrier)
    const eofNonce = `d-retire-eof-${randomUUID().slice(0, 8)}`
    await attachWhenAttachable(openedEof.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [stdioDeclaration(host, { tag: 'd-retire-eof', proof: proofPath, nonce: eofNonce })],
    }, 'A EOF lease resume')
    await waitForScoped(host, sessionA, true, 'A EOF lease tools present')
    const eofChild = await realChildIdentity(proofPath, 'd-retire-eof', 'A EOF mount')
    children.push(eofChild)
    const beforeEofEcho = scene.sessionEvents(sessionA)?.length ?? 0
    const eofEcho = await openedEof.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: `B1_ECHO_A ${eofNonce}` }],
    })
    expect(eofEcho.stopReason, 'the EOF lease really executed a scoped echo').toBe('end_turn')
    await waitForPromptTurn(scene, sessionA, beforeEofEcho, `B1_ECHO_A ${eofNonce}`, 'A EOF lease echo')
    const eofEvents = (scene.sessionEvents(sessionA) ?? []).slice(beforeEofEcho)
    const eofCall = findToolCall(eofEvents, ECHO_TOOL)
    expect(eofCall, 'the EOF lease emitted the real scoped echo tool/call').toBeDefined()
    const eofCallId = toolCallIdOf(eofCall)
    const eofResult = findToolResult(eofEvents, eofCallId)
    expect(toolResultText(eofResult), 'the EOF lease echo returned the exact nonce').toContain(`b0-echo:${eofNonce}`)
    await waitForTypedToolUpdate(openedEof.view, sessionA, eofCallId, 'completed', 'A EOF lease typed update')
    const eofModel = await waitForModelRecord(workRoot!, sessionA, 'B1_ECHO_A', eofNonce, 'A EOF lease model')
    expect(eofModel.hasEchoTool, 'A EOF lease model input saw its scoped tool').toBe(true)
    await waitForProof(proofPath,
      line => line.kind === 'tools/call' && line.tag === 'd-retire-eof' && line.nonceDigest === digest16(eofNonce),
      'A EOF lease echo call')
    const eofTerminal = track(openedEof.carrier.waitTerminal(120_000))
    await openedEof.carrier.close()
    expect((await eofTerminal.pending).ok, 'the physical EOF carrier reached a real terminal').toBe(true)
    await waitForChildTerminal(eofChild, 'EOF lease child terminal')
    await waitForScoped(host, sessionA, false, 'EOF lease scoped tools absent')
    expect(hostIdentity(await scene.hostStatus(host)), 'the Host identity survives the EOF lease').toEqual(identityBefore)
    expect(managerRow(await scene.hostStatus(host), 'after EOF').fiberUid, 'the manager row was not replaced')
      .toBe(managerBefore.fiberUid)

    // ── Runtime Peer Off retires the next leased child; Peer On admits a fresh
    //    mount on the same exact Session.
    const openedOff = await openView(scene, host, 'retire-off')
    views.push(openedOff.view)
    carriers.push(openedOff.carrier)
    const offNonce = `d-retire-off-${randomUUID().slice(0, 8)}`
    await attachWhenAttachable(openedOff.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [stdioDeclaration(host, { tag: 'd-retire-off', proof: proofPath, nonce: offNonce })],
    }, 'A Off lease resume')
    await waitForScoped(host, sessionA, true, 'A Off lease tools present')
    const offChild = await realChildIdentity(proofPath, 'd-retire-off', 'A Off mount')
    children.push(offChild)
    expect(await scene.acpAccess(peer, false), 'the runtime ACP listener is disabled').toMatchObject({
      ok: true,
      status: 'disabled',
    })
    await openedOff.carrier.waitTerminal(120_000)
    await waitForChildTerminal(offChild, 'Off lease child terminal')
    await waitForScoped(host, sessionA, false, 'Off lease scoped tools absent')
    expect(hostIdentity(await scene.hostStatus(host)), 'the Host identity survives runtime Off').toEqual(identityBefore)
    expect(managerRow(await scene.hostStatus(host), 'after Off').fiberUid, 'the manager row was not replaced')
      .toBe(managerBefore.fiberUid)
    expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled again').toMatchObject({
      ok: true,
      status: 'enabled',
    })
    const openedOn = await openView(scene, host, 'retire-on')
    views.push(openedOn.view)
    carriers.push(openedOn.carrier)
    const onNonce = `d-retire-on-${randomUUID().slice(0, 8)}`
    await attachWhenAttachable(openedOn.view, acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspaceA,
      mcpServers: [stdioDeclaration(host, { tag: 'd-retire-on', proof: proofPath, nonce: onNonce })],
    }, 'A On lease resume')
    await waitForScoped(host, sessionA, true, 'A On lease tools present')
    const onChild = await realChildIdentity(proofPath, 'd-retire-on', 'A On mount')
    children.push(onChild)
    const beforeOnEcho = scene.sessionEvents(sessionA)?.length ?? 0
    const onEcho = await openedOn.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: `B1_ECHO_A ${onNonce}` }],
    })
    expect(onEcho.stopReason, 'the re-enabled listener admits a real scoped echo').toBe('end_turn')
    await waitForPromptTurn(scene, sessionA, beforeOnEcho, `B1_ECHO_A ${onNonce}`, 'A On echo')
    const onEvents = (scene.sessionEvents(sessionA) ?? []).slice(beforeOnEcho)
    const onCall = findToolCall(onEvents, ECHO_TOOL)
    expect(onCall, 'the On lease emitted the real scoped echo tool/call').toBeDefined()
    const onCallId = toolCallIdOf(onCall)
    const onResult = findToolResult(onEvents, onCallId)
    expect(toolResultText(onResult), 'the On lease echo returned the exact nonce').toContain(`b0-echo:${onNonce}`)
    await waitForTypedToolUpdate(openedOn.view, sessionA, onCallId, 'completed', 'A On typed update')
    const onModel = await waitForModelRecord(workRoot!, sessionA, 'B1_ECHO_A', onNonce, 'A On model')
    expect(onModel.hasEchoTool, 'A On model input saw its scoped tool').toBe(true)
    await waitForProof(proofPath,
      line => line.kind === 'tools/call' && line.tag === 'd-retire-on' && line.nonceDigest === digest16(onNonce),
      'A On echo call')
    expect(await openedOn.view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'the On lease closes with a real detach').toEqual({})
    await waitForChildTerminal(onChild, 'On lease child terminal')
    await waitForScoped(host, sessionA, false, 'On lease scoped tools absent')
    await openedOn.view.close()
    await openedOn.carrier.close()

    // ── Final: all owned real children and carriers are terminal, and the Host
    //    plus the global manager owner were never replaced.
    for (const child of children) await waitForChildTerminal(child, 'owned child terminal')
    for (const carrier of carriers) {
      const terminal = await carrier.waitTerminal(30_000)
      expect(terminal.kind === 'socket-close' || terminal.kind === 'exit', 'the owned carrier reached a real terminal').toBe(true)
    }
    const statusAfter = await scene.hostStatus(host)
    expect(hostIdentity(statusAfter), 'the real Host identity survives every retirement boundary').toEqual(identityBefore)
    expect(managerRow(statusAfter, 'final').fiberUid, 'the official mcp-manager row was not replaced').toBe(managerBefore.fiberUid)
    expect(await scene.acpAccess(peer), 'the peer still reads the enabled listener').toMatchObject({ ok: true, status: 'enabled' })
  } catch (error) {
    primaryError = error
  } finally {
    // Release every owned case barrier first so held prompts/turns can settle;
    // only then close the physical carriers and join the tracked promises.
    if (typeof host?.workloadRoot === 'string') {
      for (const path of [join(host.workloadRoot, 'd-stdio-hold.arm'),
        join(host.workloadRoot, 'd-stdio-hold.release')]) {
        try { releaseBarrier(path) } catch (error) { cleanupErrors.push(asError(error)) }
      }
    }
    if (typeof host?.holdReleasePath === 'string') {
      try { releaseBarrier(host.holdReleasePath) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const view of views) {
      try { await view.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const carrier of carriers) {
      try { await carrier.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    if (ownedPrompt !== undefined) {
      const outcome = await ownedPrompt.pending
      if (!outcome.ok) cleanupErrors.push(asError(outcome.error))
    }
    if (ownedClose !== undefined) {
      const outcome = await ownedClose.pending
      if (!outcome.ok) cleanupErrors.push(asError(outcome.error))
    }
    if (hangPending !== undefined) await hangPending.pending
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
    primaryError === undefined ? 'ACP-D stdio case cleanup failed' : 'ACP-D stdio case and cleanup failed',
  )
})
