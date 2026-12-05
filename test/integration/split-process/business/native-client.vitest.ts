import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import sharp from 'sharp'
import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  type SessionEvent,
} from '../../../support/split-process-fixture.ts'
import { AcpRawPeer } from '../../../support/split-acp-client.ts'
import { readKernelProcess, sameKernelProcess, type KernelProcessIdentity } from '../../../../src/runtime/native-process/identity.ts'
import type {
  NativeAttachOptions,
  NativeCancellableReadResult,
  NativeClient,
  NativeClientStatus,
  NativeCommandAttachment,
  NativeCreateResult,
  NativeHostIdentity,
  NativeFileBytes,
  NativeImageAttachmentRef,
  NativeJob,
  NativeJobChunk,
  NativeJobFollowFrame,
  NativeModelSelection,
  NativeOpenResult,
  NativePermissionSelection,
  NativePlanProjection,
  NativePromptResult,
  NativePromptResolution,
  NativePromptResolutionResult,
  NativeSession,
  NativeSessionChange,
  NativeSessionConfiguration,
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionPolicyRead,
  NativeSessionState,
  NativeSessionSummary,
  NativeSessionView,
  NativeSessionWaitResult,
  NativeScopedMcpServer,
  NativeSubagentModelSettings,
  NativeSubagentSnapshot,
  NativeWorkspaceRoster,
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

const evidenceDir = process.env.NAF1_NATIVE_EVIDENCE_DIR === undefined
  ? join(process.cwd(), 'temp', 'paseo', 'evidence', 'naf1-native-qualification')
  : process.env.NAF1_NATIVE_EVIDENCE_DIR
mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * The same canonical 1x1 PNG literal used by the TUI command-attachment anchor.
 * The official image admission keeps this fixture's bytes unchanged, so the
 * Native command test can compare the Host Store readback digest exactly.
 */
const PNG_1X1_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function countFiles(root: string): number {
  return existsSync(root)
    ? readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length
    : 0
}

function hasEstablishedSocket(port: number): boolean {
  const result = spawnSync('lsof', ['-a', '-p', String(process.pid), '-iTCP', '-sTCP:ESTABLISHED', '-nP', '-F', 'n'], { encoding: 'utf8' })
  // lsof exits 1 when nothing matches; a missing/failed probe is not an
  // absence, so it must never satisfy a release negative control.
  if (result.error !== undefined) throw new Error(`lsof probe failed: ${result.error.message}`)
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`lsof probe exited ${String(result.status)}: ${result.stderr.trim()}`)
  }
  const remotePort = new RegExp(`:${String(port)}$`, 'u')
  return result.status === 0 && result.stdout.split('\n').some(line => {
    if (!line.startsWith('n')) return false
    const remote = line.slice(1).split('->')[1]
    return remote !== undefined && remotePort.test(remote)
  })
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'object' && part !== null && 'text' in part
    && typeof part.text === 'string' ? part.text : '').join('')
}

function eventText(event: SessionEvent | undefined): string {
  return textOf(event?.data?.message?.content) || textOf(event?.data?.content)
}

function isUser(event: SessionEvent | undefined, text: string): boolean {
  return event?.type === 'user/message' && eventText(event) === text
}

/** Local structural helper union for generic result assertions; not a product export. */
type NativeResultLike<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'accepted'; readonly value?: T }
  | { readonly kind: 'committed'; readonly value: T }
  | {
    readonly kind: 'published-with-error'
    readonly sessionId: string
    readonly code: string
    readonly message: string
    readonly requestedSessionId?: string
  }
  | {
    readonly kind: 'not-dispatched' | 'rejected' | 'unknown' | 'unsupported' | 'unavailable' | 'stale' | 'closed'
    readonly code: string
    readonly message: string
    readonly commandId?: string
  }

function resultSummary(result: { readonly kind: string; readonly code?: string; readonly message?: string }): string {
  return result.kind === 'ok' || result.kind === 'committed' || result.kind === 'accepted'
    ? result.kind
    : JSON.stringify({ kind: result.kind, code: result.code, message: result.message })
}

function ok<T>(result: NativeResultLike<T>, label: string): T {
  expect(result.kind, `${label}: ${resultSummary(result)}`).toBe('ok')
  assert(result.kind === 'ok')
  return result.value
}

function committed<T>(result: NativeResultLike<T>, label: string): T {
  expect(result.kind, `${label}: ${resultSummary(result)}`).toBe('committed')
  assert(result.kind === 'committed')
  return result.value
}

function accepted(result: NativePromptResult, label: string): { readonly requestId: string } {
  expect(result.kind, `${label}: ${resultSummary(result)}`).toBe('accepted')
  assert(result.kind === 'accepted')
  assert(typeof result.requestId === 'string' && result.requestId !== '')
  return { requestId: result.requestId }
}

function resolved(result: NativePromptResolutionResult, label: string): NativePromptResolution {
  expect(result.kind, `${label}: ${resultSummary(result)}`).toBe('accepted')
  assert(result.kind === 'accepted')
  return result.value
}

function methodOf(init: RequestInit | undefined): string | undefined {
  if (typeof init?.body !== 'string') return undefined
  try { return (JSON.parse(init.body) as { method?: unknown }).method as string | undefined } catch { return undefined }
}

function requestIdOfPayload(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const requestId = requestIdOfPayload(entry)
      if (requestId !== undefined) return requestId
    }
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.requestId === 'string' && record.requestId !== '') return record.requestId
  for (const entry of Object.values(record)) {
    const requestId = requestIdOfPayload(entry)
    if (requestId !== undefined) return requestId
  }
  return undefined
}

async function rewriteRemoteResponse(response: Response, rewrite: (payload: any) => void): Promise<Response> {
  const payload = await response.json()
  rewrite(payload)
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return new Response(JSON.stringify(payload), { status: response.status, headers })
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function abortPromise(signal: AbortSignal | null | undefined): Promise<never> {
  if (signal === undefined || signal === null) return new Promise<never>(() => {})
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

function acceptedVoid(result: NativeResultLike<undefined>, label: string): void {
  expect(result.kind, `${label}: ${resultSummary(result)}`).toBe('accepted')
  assert(result.kind === 'accepted')
}

function defined<T>(value: T | undefined | null, label: string): T {
  expect(value, label).not.toBeUndefined()
  expect(value, label).not.toBeNull()
  assert(value !== undefined && value !== null)
  return value
}

function seqOf(event: SessionEvent | undefined): number {
  const seq = (event as { readonly seq?: unknown } | undefined)?.seq
  expect(seq, 'durable event sequence').toBeTypeOf('number')
  assert(typeof seq === 'number')
  return seq
}

async function withAbort<T>(decision: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return await decision
  if (signal.aborted) throw signal.reason
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      decision,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

async function settleWithin<T>(promise: Promise<T>, label: string, timeoutMs = 30_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}: timed out after ${String(timeoutMs)}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function waitFor<T>(
  label: string,
  read: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 120_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (predicate(value)) return value
    if (Date.now() >= deadline) throw new Error(`${label}: timed out after ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

function durableEvents(scene: SplitProcessScene, sessionId: string): SessionEvent[] {
  return scene.sessionEvents(sessionId) ?? []
}

function eventIndex(events: readonly SessionEvent[], event: SessionEvent | undefined): number {
  assert(event !== undefined, 'expected a durable event')
  const seq = seqOf(event)
  const index = events.findIndex(item => (item as { readonly seq?: unknown }).seq === seq)
  assert(index >= 0, 'durable event sequence was not present in the authoritative log')
  return index
}

function nearestTurnStart(events: readonly SessionEvent[], event: SessionEvent): SessionEvent {
  const index = eventIndex(events, event)
  const start = events.slice(0, index).findLast(item => item.type === 'turn/start')
  assert(start !== undefined, 'durable event has no enclosing turn/start')
  return start
}

async function waitForTurnEnd(
  scene: SplitProcessScene,
  sessionId: string,
  turn: number,
  label: string,
): Promise<SessionEvent> {
  return await scene.waitForSessionEvent(sessionId, 0,
    event => event.type === 'turn/end' && event.data?.turn === turn,
    label)
}

async function waitForPromptTerminal(
  scene: SplitProcessScene,
  sessionId: string,
  requestId: string,
  label: string,
): Promise<Record<string, unknown>> {
  const user = await scene.waitForSessionEvent(sessionId, 0,
    event => event.type === 'user/message' && event.data?.source?.rpcId === requestId,
    `${label}: requestId reached durable user/message`)
  const events = durableEvents(scene, sessionId)
  const start = nearestTurnStart(events, user)
  const turn = Number(start.data?.turn)
  const end = await waitForTurnEnd(scene, sessionId, turn, `${label}: turn/end`)
  const final = durableEvents(scene, sessionId)
  return {
    requestId,
    messageId: user.data?.id,
    userSeq: seqOf(user),
    turn,
    turnStartSeq: seqOf(start),
    turnEndSeq: seqOf(end),
    stepStarts: final.filter(event => event.type === 'step/start' && event.data?.turn === turn).map(seqOf),
    stepEnds: final.filter(event => event.type === 'step/end' && event.data?.turn === turn).map(seqOf),
  }
}

function watchSession(session: NativeSession): {
  readonly latest: () => NativeSessionView | undefined
  readonly events: () => readonly NativeSessionEvent[]
  readonly changes: () => readonly NativeSessionChange[]
  readonly transientCount: () => number
  readonly failure: () => unknown
  readonly release: () => void
} {
  let latest: NativeSessionView | undefined
  let failure: unknown
  let transients = 0
  const bySeq = new Map<number, NativeSessionEvent>()
  const changes: NativeSessionChange[] = []
  const off = session.subscribe(result => {
    if (result.kind !== 'ok') {
      failure ??= result
      return
    }
    latest = result.value
    changes.push(result.value.window.change)
    for (const entry of result.value.window.entries) {
      if (entry.type === 'transient') transients += 1
      else bySeq.set(entry.event.seq, entry.event)
    }
  })
  return {
    latest: () => latest,
    events: () => [...bySeq.values()],
    changes: () => changes,
    transientCount: () => transients,
    failure: () => failure,
    release: off,
  }
}

function promptStepNumber(scene: SplitProcessScene, sessionId: string, requestId: string): number {
  const events = scene.sessionEvents(sessionId) ?? []
  const user = events.find(event => event.type === 'user/message' && event.data?.source?.rpcId === requestId)
  const userSeq = user?.seq
  assert(typeof userSeq === 'number')
  const prior = events.filter(event => typeof event.seq === 'number' && event.seq < userSeq)
  const turn = prior.findLast(event => event.type === 'turn/start')
  const turnSeq = turn?.seq
  assert(typeof turnSeq === 'number')
  const step = prior.findLast(event => event.type === 'step/start' && typeof event.seq === 'number' && event.seq > turnSeq
    && event.data?.turn === turn?.data?.turn)
  assert(typeof step?.data?.step === 'number')
  return step.data.step
}

async function createSession(
  scene: SplitProcessScene,
  client: NativeClient,
  label: string,
): Promise<{
  readonly sessionId: string
  readonly session: NativeSession
  readonly workspacePath: string
  readonly workspaceId: string
  readonly workspaceTitle: string
}> {
  const workspacePath = join(scene.workDir, `native-workspace-${label}`)
  mkdirSync(workspacePath, { recursive: true, mode: 0o700 })
  writeFileSync(join(workspacePath, 'host-marker.txt'), `native-host-${label}\n`, { mode: 0o600, flag: 'wx' })
  const workspace = committed(await client.createWorkspace(workspacePath), `${label}: createWorkspace`)
  expect(workspace.workspace.path).toBe(workspacePath)
  const created = committed(await client.createSession({ workspaceId: workspace.workspace.workspaceId, agentPreset: 'standard' }), `${label}: createSession`)
  const opened = ok(await client.openSession(created.sessionId), `${label}: openSession`)
  return {
    sessionId: created.sessionId,
    session: opened,
    workspacePath,
    workspaceId: workspace.workspace.workspaceId,
    workspaceTitle: workspace.workspace.title,
  }
}

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return { home, cwd }
}

async function attach(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  options: Pick<NativeAttachOptions, 'onQuestion' | 'onApproval' | 'signal'> = {},
): Promise<NativeClient> {
  return await attachNativeClient({
    dshAnchor: scene.installation.anchor,
    profile: 'pi-tui',
    expectedScopeId: scene.scope.scopeId,
    expectedInstanceId: host.ready.localHost.instanceId,
    ...options,
  })
}

interface NativeMuxSocket {
  readonly url: string
  readonly readyState: number
  send(data: string): void
  terminate(): void
  addEventListener(type: string, listener: (event: { readonly data?: unknown }) => void, options?: { readonly once?: boolean }): void
  removeEventListener(type: string, listener: (event: { readonly data?: unknown }) => void, options?: { readonly once?: boolean }): void
}

interface NativeMuxHeldFrame {
  readonly socket: NativeMuxSocket
  readonly streamId: string
  readonly endpoint: string
  readonly value: Record<string, any>
}

interface NativeMuxControl {
  arm(endpoint?: string): void
  releaseHeld(): void
  terminate(socket?: NativeMuxSocket): NativeMuxSocket | undefined
  opens(): readonly {
    readonly socket: NativeMuxSocket
    readonly streamId: string
    readonly endpoint: string
    readonly payload?: Record<string, any>
  }[]
  cancels(): readonly { readonly socket: NativeMuxSocket; readonly streamId: string; readonly endpoint: string }[]
  rows(): readonly { readonly socket: NativeMuxSocket; readonly streamId: string; readonly value: Record<string, any> }[]
  heldRecords(): readonly NativeMuxHeldFrame[]
  heldCount(): number
  /** Replace exactly one next `item` delivery envelope on this socket/stream. */
  replaceNextItem(socket: NativeMuxSocket, streamId: string, envelope: Record<string, unknown>): void
  replacedFrames(): readonly { readonly streamId: string; readonly originalType: unknown }[]
  dispose(): void
}

async function installNativeMuxControl(
  nativeEntry: string,
  origin: string,
  options: { readonly holdEndpoint?: string; readonly observeEndpoints?: readonly string[] } = {},
): Promise<NativeMuxControl> {
  const requireFromNative = createRequire(nativeEntry)
  const module = await import(pathToFileURL(requireFromNative.resolve('ws')).href) as { readonly default?: unknown }
  const prototype = (module.default as { readonly prototype: NativeMuxSocket }).prototype
  const originalSend = prototype.send
  const originalAdd = prototype.addEventListener
  const originalRemove = prototype.removeEventListener
  const wrappers = new WeakMap<NativeMuxSocket, Map<(event: { readonly data?: unknown }) => void, (event: { readonly data?: unknown }) => void>>()
  const streams = new WeakMap<NativeMuxSocket, Map<string, string>>()
  const targetSockets = new Set<NativeMuxSocket>()
  const opens: Array<{
    readonly socket: NativeMuxSocket
    readonly streamId: string
    readonly endpoint: string
    readonly payload?: Record<string, any>
  }> = []
  const cancels: Array<{ readonly socket: NativeMuxSocket; readonly streamId: string; readonly endpoint: string }> = []
  const rows: Array<{ readonly socket: NativeMuxSocket; readonly streamId: string; readonly value: Record<string, any> }> = []
  const held: Array<{ readonly record: NativeMuxHeldFrame; readonly deliver: () => void }> = []
  let replacement: { readonly socket: NativeMuxSocket; readonly streamId: string; readonly envelope: Record<string, unknown> } | undefined
  const replacedFrames: Array<{ readonly streamId: string; readonly originalType: unknown }> = []
  let armed = false
  let heldEndpoint = options.holdEndpoint
  let holdNextStream = false
  let heldStreamId: string | undefined
  let heldBaseline = false
  const expected = new URL(origin)
  const isTarget = (socket: NativeMuxSocket): boolean => {
    try {
      const url = new URL(socket.url)
      return url.host === expected.host && url.pathname === '/api/remote.mux'
    } catch {
      return false
    }
  }
  const frameOf = (data: unknown): Record<string, any> | undefined => {
    const text = typeof data === 'string' ? data : data instanceof Uint8Array ? Buffer.from(data).toString('utf8') : undefined
    if (text === undefined) return undefined
    try { return JSON.parse(text) as Record<string, any> } catch { return undefined }
  }
  prototype.send = function (data: string): void {
    const result = originalSend.call(this, data)
    if (!isTarget(this)) return result
    targetSockets.add(this)
    const frame = frameOf(data)
    if (frame?.type === 'open' && typeof frame.streamId === 'string' && typeof frame.endpoint === 'string') {
      const endpoints = streams.get(this) ?? new Map<string, string>()
      endpoints.set(frame.streamId, frame.endpoint)
      streams.set(this, endpoints)
      opens.push({
        socket: this,
        streamId: frame.streamId,
        endpoint: frame.endpoint,
        ...typeof frame.payload === 'object' && frame.payload !== null ? { payload: frame.payload as Record<string, any> } : {},
      })
      if (armed && holdNextStream && frame.endpoint === heldEndpoint && heldStreamId === undefined) {
        heldStreamId = frame.streamId
      }
    }
    if (frame?.type === 'cancel' && typeof frame.streamId === 'string') {
      const endpoint = streams.get(this)?.get(frame.streamId)
      if (endpoint !== undefined) cancels.push({ socket: this, streamId: frame.streamId, endpoint })
    }
    return result
  }
  prototype.addEventListener = function (
    type: string,
    listener: (event: { readonly data?: unknown }) => void,
    listenerOptions?: { readonly once?: boolean },
  ): void {
    if (type !== 'message') return originalAdd.call(this, type, listener, listenerOptions)
    const wrapper = (event: { readonly data?: unknown }): void => {
      if (isTarget(this)) {
        const frame = frameOf(event.data)
        if (frame?.type === 'item' && typeof frame.streamId === 'string') {
          if (replacement !== undefined && replacement.socket === this && replacement.streamId === frame.streamId) {
            const pending = replacement
            replacement = undefined
            replacedFrames.push({ streamId: frame.streamId, originalType: frame.value?.type })
            listener.call(this, { data: JSON.stringify(pending.envelope) })
            return
          }
          const endpoint = streams.get(this)?.get(frame.streamId)
          if (endpoint !== undefined && options.observeEndpoints?.includes(endpoint) && typeof frame.value === 'object' && frame.value !== null) {
            rows.push({ socket: this, streamId: frame.streamId, value: frame.value as Record<string, any> })
          }
          const baseline = typeof frame.value === 'object' && frame.value !== null
            && frame.value.type === 'baseline'
            && typeof frame.value.value === 'object' && frame.value.value !== null
            && Array.isArray(frame.value.value.items)
          const snapshot = typeof frame.value === 'object' && frame.value !== null
            && frame.value.type === 'snapshot'
            && typeof frame.value.header === 'object' && frame.value.header !== null
          if (armed && endpoint !== undefined && endpoint === heldEndpoint
            && (!holdNextStream || (frame.streamId === heldStreamId && (baseline || snapshot) && !heldBaseline))) {
            held.push({
              record: { socket: this, streamId: frame.streamId, endpoint, value: frame.value as Record<string, any> },
              deliver: () => { wrapper(event) },
            })
            if (holdNextStream) heldBaseline = true
            return
          }
        }
      }
      listener.call(this, event)
    }
    const socketWrappers = wrappers.get(this) ?? new Map()
    socketWrappers.set(listener, wrapper)
    wrappers.set(this, socketWrappers)
    try {
      originalAdd.call(this, type, wrapper, listenerOptions)
    } catch (error) {
      socketWrappers.delete(listener)
      throw error
    }
  }
  prototype.removeEventListener = function (
    type: string,
    listener: (event: { readonly data?: unknown }) => void,
    listenerOptions?: { readonly once?: boolean },
  ): void {
    const wrapper = wrappers.get(this)?.get(listener)
    if (wrapper !== undefined) {
      wrappers.get(this)?.delete(listener)
      return originalRemove.call(this, type, wrapper, listenerOptions)
    }
    return originalRemove.call(this, type, listener, listenerOptions)
  }
  return {
    arm: endpoint => {
      if (endpoint !== undefined) {
        heldEndpoint = endpoint
        holdNextStream = true
        heldStreamId = undefined
        heldBaseline = false
      }
      armed = true
    },
    releaseHeld: () => {
      armed = false
      holdNextStream = false
      for (const item of held.splice(0)) item.deliver()
    },
    terminate: socket => {
      const target = socket ?? [...targetSockets].find(candidate => candidate.readyState === 1)
      target?.terminate()
      return target
    },
    opens: () => opens,
    cancels: () => cancels,
    rows: () => rows,
    heldRecords: () => held.map(item => item.record),
    heldCount: () => held.length,
    replaceNextItem: (socket, streamId, envelope) => {
      replacement = { socket, streamId, envelope }
    },
    replacedFrames: () => replacedFrames,
    dispose: () => {
      armed = false
      holdNextStream = false
      held.length = 0
      prototype.send = originalSend
      prototype.addEventListener = originalAdd
      prototype.removeEventListener = originalRemove
    },
  }
}

function statusIdentity(status: NativeClientStatus): NativeHostIdentity {
  expect(status.transport).toBe('connected')
  expect(status.sessionAccess).toBe('current')
  const serialized = JSON.stringify(status)
  for (const forbidden of ['hostHome', 'profileDir', 'dshHome', 'origin', 'cookie', 'launch.json']) {
    expect(serialized).not.toContain(forbidden)
  }
  return status.identity
}

let attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>

test('qualifies the installed Native Client attachment and realm lifecycle', { timeout: 600_000 }, async () => {
  const scene = await createSplitProcessScene()
  const previousEnv = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR,
  }
  const evidence: Record<string, any> = {
    startedAt: new Date().toISOString(),
    candidate: scene.candidate,
    scope: scene.scope,
    installation: {
      anchor: scene.installation.anchor,
      dshHome: scene.installation.dshHome,
      profileDir: scene.installation.profileDir,
    },
    results: {} as Record<string, string>,
  }
  const save = (): void => {
    writeFileSync(join(evidenceDir, 'native-attachment-evidence.json'), JSON.stringify(evidence, null, 2), { mode: 0o600 })
  }
  const pass = (name: string, detail: unknown): void => {
    evidence.results[name] = 'PASS'
    evidence[name] = detail
    save()
  }
  let primary: unknown
  try {
    process.env.HOME = scene.installation.base.env.HOME
    process.env.DSH_HOME = scene.installation.dshHome
    process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
    const nativeEntry = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'native-client.mjs')
    expect(existsSync(nativeEntry), `installed Native entry is absent: ${nativeEntry}`).toBe(true)
    ;({ attachNativeClient } = await import(pathToFileURL(nativeEntry).href) as {
      attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
    })
    evidence.nativeEntry = nativeEntry
    save()

    // Pre-auth negatives run before any Host exists or authentication is attempted.
    {
      const base = { dshAnchor: scene.installation.anchor, profile: 'pi-tui', expectedScopeId: scene.scope.scopeId }
      await expect(attachNativeClient(base)).rejects.toMatchObject({ code: 'NATIVE_CLIENT_HOST_UNAVAILABLE' })
      await expect(attachNativeClient({ ...base, expectedScopeId: 'foreign-scope' })).rejects.toMatchObject({ code: 'NATIVE_CLIENT_SCOPE_MISMATCH' })
      const preCancelled = new AbortController()
      preCancelled.abort(new Error('pre-cancel'))
      await expect(attachNativeClient({ ...base, signal: preCancelled.signal })).rejects.toThrow('pre-cancel')
      const fakeAnchorDir = join(scene.workDir, 'foreign-dsh-anchor')
      mkdirSync(fakeAnchorDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(fakeAnchorDir, 'package.json'), JSON.stringify({ name: 'not-dsh', version: '0.2.2-rc.5' }), { mode: 0o600 })
      await expect(attachNativeClient({ ...base, dshAnchor: join(fakeAnchorDir, 'package.json') }))
        .rejects.toMatchObject({ code: 'NATIVE_CLIENT_UNSUPPORTED_DSH' })
      pass('pre-auth-negatives', { missingHost: true, foreignScope: true, preCancelled: true, foreignPackage: true })
    }

    // One real Host carries the stale-registry, authentication, realm,
    // explicit close and same-realm reattach lifecycle; it creates no Session.
    {
      const host = await scene.startHost({ scenario: 'foreground-tool', holdTool: true })
      const origin = defined(host.ready.localHost.origin, 'Native attachment Host origin')
      const hostPort = Number(new URL(origin).port)
      let first: NativeClient | undefined
      let fresh: NativeClient | undefined
      try {
        const recordPath = join(scene.scopeDir, 'instance.json')
        const originalRecord = readFileSync(recordPath, 'utf8')
        try {
          const stale = JSON.parse(originalRecord)
          stale.hostPid = process.pid
          if (stale.hostKernelIdentity !== undefined) stale.hostKernelIdentity.pid = process.pid
          writeFileSync(recordPath, JSON.stringify(stale), { mode: 0o600 })
          await expect(attachNativeClient({
            dshAnchor: scene.installation.anchor,
            profile: 'pi-tui',
            expectedScopeId: scene.scope.scopeId,
          })).rejects.toMatchObject({ code: 'NATIVE_CLIENT_HOST_STALE' })
        } finally {
          writeFileSync(recordPath, originalRecord, { mode: 0o600 })
        }
        const launchPath = join(scene.scopeDir, 'launch.json')
        const originalLaunch = readFileSync(launchPath, 'utf8')
        try {
          const invalidAuth = JSON.parse(originalLaunch)
          invalidAuth.connectUrl = 'http://127.0.0.1:1/connect'
          writeFileSync(launchPath, JSON.stringify(invalidAuth), { mode: 0o600 })
          await expect(attachNativeClient({
            dshAnchor: scene.installation.anchor,
            profile: 'pi-tui',
            expectedScopeId: scene.scope.scopeId,
          })).rejects.toThrow()
        } finally {
          writeFileSync(launchPath, originalLaunch, { mode: 0o600 })
        }
        pass('pre-auth-host-negatives', { staleRegistry: true, invalidAuth: true })
        const damagedLink = join(dirname(nativeEntry), 'ds01r-unused-dangling.mjs')
        symlinkSync(join(scene.installation.dshHome, 'ds01r-missing-payload.mjs'), damagedLink)
        try {
          first = await attach(scene, host)
        } finally {
          unlinkSync(damagedLink)
        }
        const initial = ok(first.status(), 'initial status')
        const identity = statusIdentity(initial)
        expect(initial.sessionAccess).toBe('current')
        expect(initial.pendingInteractions).toBe(0)
        expect(identity.scopeId).toBe(scene.scope.scopeId)
        expect(identity.instanceId).toBe(host.ready.localHost.instanceId)
        expect(identity.hostPid).toBe(host.ready.localHost.hostPid)
        expect(identity.buildId).toBe(host.ready.localHost.buildId)
        expect(identity.dshVersion).toBe('0.2.2-rc.5')
        expect(identity.protocol).toBe('dsh-pi-tui/local/3')
        if (process.platform === 'darwin') {
          expect(identity.kernel).toEqual({ ...host.ready.localHost.hostKernelIdentity, platform: 'darwin' })
        } else {
          expect(identity.kernel).toEqual({ platform: 'linux', hostStarttime: host.ready.localHost.hostStarttime })
        }
        const statuses: NativeResultLike<NativeClientStatus>[] = []
        const offStatus = first.subscribeStatus(result => { statuses.push(result) })
        expect(statuses.length).toBeGreaterThan(0)
        expect(statuses.at(-1)).toMatchObject({ kind: 'ok', value: { sessionAccess: 'current' } })
        offStatus()
        await expect(attach(scene, host)).rejects.toMatchObject({ code: 'NATIVE_CLIENT_REALM_BUSY' })
        const duplicateEntry = await import(`${pathToFileURL(nativeEntry).href}?native-realm-copy`) as {
          attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
        }
        await expect(duplicateEntry.attachNativeClient({
          dshAnchor: scene.installation.anchor,
          profile: 'pi-tui',
          expectedScopeId: scene.scope.scopeId,
          expectedInstanceId: host.ready.localHost.instanceId,
        })).rejects.toMatchObject({ code: 'NATIVE_CLIENT_REALM_BUSY' })
        const hostStatus = await scene.hostStatus(host)
        expect(hostStatus.localHost.instanceId).toBe(identity.instanceId)

        // The real physical socket is the lifecycle witness: it must exist
        // before the explicit close and be gone after the close settled.
        await waitFor('Native socket established', () => hasEstablishedSocket(hostPort), value => value, 30_000)
        const closingClient = first
        const beforeClose = ok(closingClient.status(), 'status before close')
        expect(beforeClose.sessionAccess).toBe('current')
        let closeFromStatus: Promise<void> | undefined
        let reentrantArmed = false
        const offCloseReentry = closingClient.subscribeStatus(() => {
          if (reentrantArmed) closeFromStatus ??= closingClient.close()
        })
        reentrantArmed = true
        const firstClose = closingClient.close()
        expect(closeFromStatus).toBe(firstClose)
        expect(closingClient.close()).toBe(firstClose)
        offCloseReentry()
        await firstClose
        const terminalStatus = ok(closingClient.status(), 'terminal status after close')
        expect(terminalStatus.transport).toBe('closed')
        expect(terminalStatus.sessionAccess).toBe('closed')
        expect(terminalStatus.pendingInteractions).toBe(0)
        expect(terminalStatus.generationId).toBeUndefined()
        const lateStatus: NativeResultLike<NativeClientStatus>[] = []
        const offLate = closingClient.subscribeStatus(result => { lateStatus.push(result) })
        expect(lateStatus).toEqual([{ kind: 'ok', value: terminalStatus }])
        offLate()
        await waitFor('Native socket released after close', () => !hasEstablishedSocket(hostPort), value => value, 30_000)
        {
          const closedFetch = globalThis.fetch
          let closedDispatches = 0
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) !== undefined) closedDispatches += 1
            return await closedFetch(input, init)
          }
          try {
            expect((await closingClient.readSessionState(`native-absent-${Date.now()}`)).kind).toBe('closed')
            expect((await closingClient.readSessionInfo(`native-absent-${Date.now()}`)).kind).toBe('closed')
            expect(closedDispatches, 'a closed root must not dispatch a passive read').toBe(0)
          } finally {
            globalThis.fetch = closedFetch
          }
        }

        // A real pending attach acquires its socket, then the caller abort must
        // fail closed and release that socket without touching the running Host.
        const startupAbort = new AbortController()
        const cancelledAttach = attachNativeClient({
          dshAnchor: scene.installation.anchor,
          profile: 'pi-tui',
          expectedScopeId: scene.scope.scopeId,
          expectedInstanceId: host.ready.localHost.instanceId,
          signal: startupAbort.signal,
        })
        const cancelledOutcome = cancelledAttach.then(
          () => ({ resolved: true as const }),
          error => ({ resolved: false as const, error }),
        )
        let startupCancel: { code?: string; message: string; socketAcquired: boolean; socketReleased: boolean } | undefined
        try {
          await waitFor('startup Socket acquired', () => hasEstablishedSocket(hostPort), acquired => acquired, 30_000)
          startupAbort.abort(new Error('startup-cancel'))
          const outcome = await cancelledOutcome
          expect(outcome.resolved).toBe(false)
          if (!outcome.resolved) {
            startupCancel = {
              code: (outcome.error as { code?: string }).code,
              message: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
              socketAcquired: true,
              socketReleased: false,
            }
          }
          await waitFor('startup Socket released', () => !hasEstablishedSocket(hostPort), released => released, 30_000)
          if (startupCancel !== undefined) startupCancel.socketReleased = true
        } finally {
          startupAbort.abort(new Error('startup-cancel'))
          await cancelledOutcome
        }
        expect(startupCancel?.code).not.toBe('NATIVE_CLIENT_REALM_BUSY')
        expect(startupCancel?.message).toContain('startup-cancel')
        expect(startupCancel?.socketAcquired).toBe(true)
        expect(startupCancel?.socketReleased).toBe(true)
        await expect(attachNativeClient({
          dshAnchor: scene.installation.anchor,
          profile: 'pi-tui',
          expectedScopeId: scene.scope.scopeId,
          expectedInstanceId: 'foreign-instance',
        })).rejects.toMatchObject({ code: 'NATIVE_CLIENT_INSTANCE_MISMATCH' })

        fresh = await attach(scene, host)
        const reattached = ok(fresh.status(), 'reattach status')
        expect(reattached.sessionAccess).toBe('current')
        expect(reattached.identity.instanceId).toBe(identity.instanceId)
        expect(reattached.generationId).toBeTypeOf('number')
        const hostAfterClose = await scene.hostStatus(host)
        expect(hostAfterClose.localHost.instanceId).toBe(identity.instanceId)
        expect(hostAfterClose.localHost.hostPid).toBe(identity.hostPid)
        pass('attach-status-realm-close-reattach', {
          identity,
          generationId: reattached.generationId,
          beforeCloseSessionAccess: beforeClose.sessionAccess,
          terminalStatus,
          lateStatusKind: lateStatus[0]?.kind,
          socketLifecycle: { acquired: true, released: true, reattached: true },
          startupCancel,
          hostAfterClose: { instanceId: hostAfterClose.localHost.instanceId, hostPid: hostAfterClose.localHost.hostPid },
          duplicateEntryRejected: true,
          hostUnchanged: true,
        })
      } finally {
        try {
          await first?.close()
        } finally {
          await fresh?.close()
          await scene.stopHost(host)
        }
      }
    }

    // A Connection rollover before attach publication must fail closed, then permit a fresh root.
    {
      const host = await scene.startHost({ scenario: 'foreground-tool', holdTool: true })
      const origin = defined(host.ready.localHost.origin, 'Native startup-rollover Host origin')
      let mux: NativeMuxControl | undefined
      const originalFetch = globalThis.fetch
      let listCalls = 0
      let firstListArrived = false
      let replacementListArrived = false
      let releaseFirstList!: () => void
      const heldFirstList = new Promise<void>(resolve => {
        releaseFirstList = () => resolve()
      })
      let pendingAttach: Promise<{ readonly kind: 'ok'; readonly value: NativeClient } | { readonly kind: 'error'; readonly error: unknown }> | undefined
      const attachAbort = new AbortController()
      globalThis.fetch = async (input, init) => {
        let method: unknown
        if (typeof init?.body === 'string') {
          try { method = JSON.parse(init.body)?.method } catch { method = undefined }
        }
        if (method !== 'session/list') return await originalFetch(input, init)
        const call = ++listCalls
        const response = await originalFetch(input, init)
        if (call === 1) {
          firstListArrived = true
          await heldFirstList
        } else {
          replacementListArrived = true
        }
        return response
      }
      try {
        mux = await installNativeMuxControl(nativeEntry, origin, { observeEndpoints: ['$events'] })
        pendingAttach = attach(scene, host, { signal: attachAbort.signal }).then(
          value => ({ kind: 'ok' as const, value }),
          error => ({ kind: 'error' as const, error }),
        )
        await waitFor('startup rollover first list response', () => firstListArrived,
          value => value, 20_000)
        const firstControl = defined(await waitFor('startup rollover first control stream', () => mux?.opens().find(open => open.endpoint === '$events'),
          open => open !== undefined), 'startup rollover first control stream')
        const oldSocket = defined(mux.terminate(firstControl.socket), 'startup rollover exact control socket')
        expect(oldSocket).toBe(firstControl.socket)
        const replacementControl = defined(await waitFor('startup rollover replacement control stream', () => mux?.opens().find(open =>
          open.endpoint === '$events' && open.socket !== oldSocket), open => open !== undefined), 'startup rollover replacement control stream')
        await waitFor('startup rollover replacement list response', () => replacementListArrived,
          value => value, 20_000)
        releaseFirstList()
        const outcome = await settleWithin(defined(pendingAttach, 'startup rollover pending attach'), 'startup rollover attach settlement', 30_000)
        if (outcome.kind === 'ok') await outcome.value.close()
        expect(outcome.kind).toBe('error')
        if (outcome.kind === 'error') expect(outcome.error).toMatchObject({ code: 'NATIVE_GENERATION_STALE' })
        const fresh = await attach(scene, host)
        try {
          const status = ok(fresh.status(), 'startup rollover fresh status')
          expect(status.identity.instanceId).toBe(host.ready.localHost.instanceId)
          expect(status.sessionAccess).toBe('current')
          pass('startup-rollover-refused-fresh-root', {
            firstControlStreamId: firstControl.streamId,
            replacementControlStreamId: replacementControl.streamId,
            listCalls,
            freshGenerationId: status.generationId,
          })
        } finally {
          await fresh.close()
        }
      } finally {
        globalThis.fetch = originalFetch
        try {
          attachAbort.abort(new Error('startup rollover qualification cleanup'))
          releaseFirstList()
          if (pendingAttach !== undefined) {
            const settled = await settleWithin(pendingAttach, 'startup rollover pending attach cleanup', 30_000)
            if (settled.kind === 'ok') await settled.value.close()
          }
        } finally {
          try {
            mux?.releaseHeld()
            mux?.dispose()
          } finally {
            await scene.stopHost(host)
          }
        }
      }
    }

    evidence.completedAt = new Date().toISOString()
  } catch (error) {
    primary = error
    evidence.status = 'FAIL'
    evidence.error = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error)
    save()
    throw error
  } finally {
    if (previousEnv.HOME === undefined) delete process.env.HOME
    else process.env.HOME = previousEnv.HOME
    if (previousEnv.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousEnv.DSH_HOME
    if (previousEnv.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = previousEnv.SPLIT_PROCESS_DSH_ANCHOR
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'Native attachment qualification and Scene cleanup both failed')
      throw cleanupError
    }
    if (primary === undefined) {
      evidence.status = 'PASS'
      save()
    }
  }
})

test('qualifies the installed Native Client business and interaction paths', { timeout: 900_000 }, async () => {
  const scene = await createSplitProcessScene()
  const previousEnv = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR,
    SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK: process.env.SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK,
  }
  const evidence: Record<string, any> = {
    startedAt: new Date().toISOString(),
    candidate: scene.candidate,
    scope: scene.scope,
    installation: {
      anchor: scene.installation.anchor,
      dshHome: scene.installation.dshHome,
      profileDir: scene.installation.profileDir,
    },
    results: {} as Record<string, string>,
  }
  const save = (): void => {
    writeFileSync(join(evidenceDir, 'native-evidence.json'), JSON.stringify(evidence, null, 2), { mode: 0o600 })
  }
  const pass = (name: string, detail: unknown): void => {
    evidence.results[name] = 'PASS'
    evidence[name] = detail
    save()
  }
  let primary: unknown
  let coldTarget: {
    readonly sessionId: string
    readonly configuredSessionId: string
    readonly workspaceId: string
    readonly workspacePath: string
    readonly promptMarker: string
    readonly promptRequestId: string
    readonly promptMessageId: string
    readonly promptTurn: number
    readonly createdTitle: string
    readonly configuredTitle: string
    readonly assistantSeqs: readonly number[]
    readonly files: {
      readonly binaryPath: string
      readonly binaryBytes: Uint8Array
      readonly baseFilePath: string
      readonly siblingPath: string
      readonly siblingBytes: Uint8Array
      readonly outsidePath: string
      readonly outsideRelative: string
      readonly outsideBytes: Uint8Array
    }
  } | undefined
  let longTarget: {
    readonly sessionId: string
    readonly oldestSeq: number
    readonly oldestRequestId: string
    readonly newestAssistantSeq: number
  } | undefined
  try {
    process.env.HOME = scene.installation.base.env.HOME
    process.env.DSH_HOME = scene.installation.dshHome
    process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
    const nativeEntry = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'native-client.mjs')
    expect(existsSync(nativeEntry), `installed Native entry is absent: ${nativeEntry}`).toBe(true)
    ;({ attachNativeClient } = await import(pathToFileURL(nativeEntry).href) as {
      attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
    })
    evidence.nativeEntry = nativeEntry
    save()

    // 1. The business Host publishes the installed identity, then real
    // Session handling, explicit close and a cold reattach.
    {
      const host = await scene.startHost({ scenario: 'foreground-tool', holdTool: true, reasoningEffort: true, enableSessionSearch: true })
      let first: NativeClient | undefined
      let second: NativeClient | undefined
      let reattachMux: NativeMuxControl | undefined
      try {
        first = await attach(scene, host)
        const initial = ok(first.status(), 'initial status')
        const identity = statusIdentity(initial)
        expect(initial.sessionAccess).toBe('current')
        expect(identity.instanceId).toBe(host.ready.localHost.instanceId)

        // 2. Workspace/Session/two handles/cold history/typed text+tool stream/config/commands.
        const initialWorkspaces = ok(await first.listWorkspaces(), 'Workspace discovery before explicit create')
        const created = await createSession(scene, first, 'basic')

        // C1: one explicit absolute Host cwd creates an ungrouped Session with
        // the exact request field, an official id and the real Host directory.
        {
          const cwdCreateDir = join(scene.workDir, 'native-cwd-create-private')
          mkdirSync(cwdCreateDir, { recursive: true, mode: 0o700 })
          const workspacesBeforeCwd = ok(await first.listWorkspaces(), 'Workspace baseline before cwd create')
          const cwdCreateBodies: Array<Record<string, any>> = []
          const cwdCreateFetch = globalThis.fetch
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) === 'session/create' && typeof init?.body === 'string') {
              cwdCreateBodies.push(JSON.parse(init.body) as Record<string, any>)
            }
            return await cwdCreateFetch(input, init)
          }
          let cwdCreated: NativeCreateResult
          let cwdInfo: NativeCancellableReadResult<NativeSessionInfo>
          try {
            cwdCreated = await first.createSession({ cwd: cwdCreateDir, agentPreset: 'standard' })
            cwdInfo = cwdCreated.kind === 'committed'
              ? await first.readSessionInfo(cwdCreated.value.sessionId)
              : { kind: 'unavailable', code: 'TEST_UNREACHED', message: 'the cwd create was not committed' }
          } finally {
            globalThis.fetch = cwdCreateFetch
          }
          expect(cwdCreated.kind, resultSummary(cwdCreated)).toBe('committed')
          assert(cwdCreated.kind === 'committed')
          expect(cwdCreateBodies, 'one explicit cwd create dispatches exactly once').toHaveLength(1)
          const cwdRequest = defined(cwdCreateBodies[0]?.payload?.args?.request, 'real cwd create request') as Record<string, any>
          expect(cwdRequest?.cwd).toBe(cwdCreateDir)
          expect(cwdRequest).not.toHaveProperty('workspaceId')
          expect(ok(cwdInfo, 'cwd-created Session header').cwd).toBe(cwdCreateDir)
          const cwdRoster = ok(await first.listSessions(), 'Session roster containing cwd create')
          expect(cwdRoster.some(row => row.sessionId === cwdCreated.value.sessionId)).toBe(true)
          const workspacesAfterCwd = ok(await first.listWorkspaces(), 'Workspace baseline after cwd create')
          expect(workspacesAfterCwd.items.map(row => row.workspaceId)).toEqual(workspacesBeforeCwd.items.map(row => row.workspaceId))
          expect(workspacesAfterCwd.items.some(row => row.sessionIds.includes(cwdCreated.value.sessionId)),
            'an ungrouped cwd create must not be attached to any Workspace').toBe(false)

          // Same fresh blank id with the same cwd/preset is the official
          // reuse path: one dispatch, the same actual id, one roster row.
          const reuseBodies: Array<Record<string, any>> = []
          const reuseFetch = globalThis.fetch
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) === 'session/create' && typeof init?.body === 'string') {
              reuseBodies.push(JSON.parse(init.body) as Record<string, any>)
            }
            return await reuseFetch(input, init)
          }
          let reused: NativeCreateResult
          try {
            reused = await first.createSession({
              cwd: cwdCreateDir,
              sessionId: cwdCreated.value.sessionId,
              agentPreset: 'standard',
            })
          } finally {
            globalThis.fetch = reuseFetch
          }
          expect(reused.kind, resultSummary(reused)).toBe('committed')
          assert(reused.kind === 'committed')
          expect(reused.value.sessionId).toBe(cwdCreated.value.sessionId)
          expect(reuseBodies, 'the blank reuse create dispatches exactly once').toHaveLength(1)
          const rosterAfterReuse = ok(await first.listSessions(), 'Session roster after blank cwd reuse')
          expect(rosterAfterReuse.filter(row => row.sessionId === cwdCreated.value.sessionId)).toHaveLength(1)

          // The no-location create sends neither field and takes the official
          // Host process default cwd, witnessed by the Host itself.
          const hostCwdProof = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
            event => event.kind === 'native-host-cwd',
            'Host process cwd proof')
          expect(hostCwdProof.pid).toBe(host.ready.localHost.hostPid)
          const defaultCwdBodies: Array<Record<string, any>> = []
          const defaultCwdFetch = globalThis.fetch
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) === 'session/create' && typeof init?.body === 'string') {
              defaultCwdBodies.push(JSON.parse(init.body) as Record<string, any>)
            }
            return await defaultCwdFetch(input, init)
          }
          let defaultCreated: NativeCreateResult
          let defaultInfo: NativeCancellableReadResult<NativeSessionInfo>
          try {
            defaultCreated = await first.createSession({ agentPreset: 'standard' })
            defaultInfo = defaultCreated.kind === 'committed'
              ? await first.readSessionInfo(defaultCreated.value.sessionId)
              : { kind: 'unavailable', code: 'TEST_UNREACHED', message: 'the default create was not committed' }
          } finally {
            globalThis.fetch = defaultCwdFetch
          }
          expect(defaultCreated.kind, resultSummary(defaultCreated)).toBe('committed')
          assert(defaultCreated.kind === 'committed')
          expect(defaultCwdBodies, 'one default-location create dispatches exactly once').toHaveLength(1)
          const defaultRequest = defined(defaultCwdBodies[0]?.payload?.args?.request, 'real default-cwd create request') as Record<string, any>
          expect(defaultRequest).not.toHaveProperty('cwd')
          expect(defaultRequest).not.toHaveProperty('workspaceId')
          expect(ok(defaultInfo, 'default-cwd Session header').cwd).toBe(hostCwdProof.cwd)

          // Input exclusivity and Host POSIX shape refuse before dispatch.
          const invalidCreateFetch = globalThis.fetch
          let invalidCreateDispatches = 0
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) === 'session/create') invalidCreateDispatches += 1
            return await invalidCreateFetch(input, init)
          }
          try {
            for (const invalid of [
              { workspaceId: created.workspaceId, cwd: cwdCreateDir },
              { workspaceId: '', cwd: cwdCreateDir },
              { cwd: 'relative/path' },
              { cwd: '' },
              { cwd: `${cwdCreateDir}\u0000suffix` },
              { cwd: 'C:\\Users\\native' },
            ]) {
              await expect(first.createSession(invalid as never)).rejects.toMatchObject({ code: 'NATIVE_CLIENT_INVALID_INPUT' })
            }
            expect(invalidCreateDispatches, 'invalid create input must dispatch no session/create').toBe(0)
          } finally {
            globalThis.fetch = invalidCreateFetch
          }
          pass('session-create-explicit-cwd', {
            sessionId: cwdCreated.value.sessionId,
            cwd: cwdCreateDir,
            hostDefaultCwd: hostCwdProof.cwd,
            hostPid: hostCwdProof.pid,
            requestCwd: cwdRequest?.cwd,
            requestWorkspaceId: cwdRequest?.workspaceId,
            reusedSameId: reused.value.sessionId,
            defaultCwdSessionId: defaultCreated.value.sessionId,
            defaultHeaderCwd: ok(defaultInfo, 'default-cwd Session header').cwd,
            ungrouped: true,
            invalidDispatches: invalidCreateDispatches,
          })
        }
        const binaryPath = 'files/native-resource.bin'
        const baseFilePath = 'files/native-base.txt'
        const siblingPath = 'files/native-sibling.bin'
        const binaryBytes = Buffer.from([0x00, 0x41, 0xc3, 0xa9, 0xe4, 0xb8, 0xad, 0xff, 0x0a, 0x7f])
        const siblingBytes = Buffer.from([0x01, 0x02, 0xfe, 0x03])
        const outsidePath = join(scene.workDir, 'native-outside-resource.bin')
        const outsideRelative = '../native-outside-resource.bin'
        const outsideBytes = Buffer.from([0xde, 0xad, 0x00, 0xbe, 0xef])
        mkdirSync(join(created.workspacePath, 'files'), { recursive: true, mode: 0o700 })
        writeFileSync(join(created.workspacePath, binaryPath), binaryBytes, { mode: 0o600, flag: 'wx' })
        writeFileSync(join(created.workspacePath, baseFilePath), 'base file for relative target resolution\n', { mode: 0o600, flag: 'wx' })
        writeFileSync(join(created.workspacePath, siblingPath), siblingBytes, { mode: 0o600, flag: 'wx' })
        writeFileSync(outsidePath, outsideBytes, { mode: 0o600, flag: 'wx' })
        const sibling = ok(await first.openSession(created.sessionId), 'second same-id handle')
        expect(sibling).not.toBe(created.session)
        expect(committed(await sibling.rename('native cold session'), 'cold title rename').title).toBe('native cold session')
        await created.session.close()
        expect(created.session.snapshot().kind).toBe('closed')
        expect(sibling.snapshot().kind).toBe('ok')
        const cold = ok(await first.readSession(created.sessionId, { maxMessages: 20 }), 'cold readSession')
        expect(cold.records.length).toBeGreaterThan(0)
        const history = ok(await sibling.history({ maxMessages: 20 }), 'cold history')
        expect(history.records.length).toBeGreaterThan(0)

        const watched = watchSession(sibling)
        const beforeInvalidPrompt = durableEvents(scene, created.sessionId).filter(event => event.type === 'user/message').length
        const invalidPrompt = await sibling.prompt({ content: [{ type: 'bogus', name: 'x.txt', bytes: new Uint8Array([1]) } as never] })
        expect(invalidPrompt.kind, `unknown prompt discriminator must fail before Host effects: ${resultSummary(invalidPrompt)}`).toBe('not-dispatched')
        expect(durableEvents(scene, created.sessionId).filter(event => event.type === 'user/message').length).toBe(beforeInvalidPrompt)
        const attachmentsRoot = join(scene.installation.dshHome, 'attachments', 'v1', 'files')
        const beforeMixedInvalid = countFiles(attachmentsRoot)
        const mixedInvalid = await sibling.prompt({ content: [
          { type: 'file', name: 'must-not-upload.txt', bytes: new Uint8Array([1]) },
          { type: 'bogus', name: 'x.txt', bytes: new Uint8Array([1]) },
        ] as never })
        expect(mixedInvalid.kind, `mixed invalid prompt must fail before upload: ${resultSummary(mixedInvalid)}`).toBe('not-dispatched')
        expect(countFiles(attachmentsRoot)).toBe(beforeMixedInvalid)
        expect(durableEvents(scene, created.sessionId).filter(event => event.type === 'user/message').length).toBe(beforeInvalidPrompt)
        const prompt = accepted(await sibling.prompt({ content: [{ type: 'text', text: 'native foreground tool' }] }), 'foreground prompt')
        const toolCall = await scene.waitForSessionEvent(created.sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'c1_foreground_tool',
          'foreground tool/call')
        // A1: while the real tool call is still held, the Registry refuses an
        // active Session without stopActivity. The SDK neither pre-stops nor
        // retries, and the held tool remains owned by the original Turn.
        {
          const beforeRefusal = ok(await first.listWorkspaces(), 'Workspace baseline before active archive refusal')
          expect(beforeRefusal.archivedSessionIds).not.toContain(created.sessionId)
          const archiveBodies: Array<Record<string, any>> = []
          const dispatched: string[] = []
          const refusalFetch = globalThis.fetch
          globalThis.fetch = async (input, init) => {
            const method = methodOf(init)
            if (method !== undefined) dispatched.push(method)
            if (method === 'workspace/archiveSession' && typeof init?.body === 'string') {
              archiveBodies.push(JSON.parse(init.body) as Record<string, any>)
            }
            return await refusalFetch(input, init)
          }
          let refusal: Awaited<ReturnType<NativeClient['setSessionArchived']>>
          try {
            refusal = await first.setSessionArchived(created.sessionId, true)
          } finally {
            globalThis.fetch = refusalFetch
          }
          expect(refusal.kind, resultSummary(refusal)).toBe('rejected')
          expect(refusal.kind === 'rejected' ? refusal.code : undefined).toBe('workspace/session-active')
          expect(archiveBodies, 'the active refusal dispatches exactly one archive').toHaveLength(1)
          const archiveRequest = defined(archiveBodies[0]?.payload?.args?.request, 'real archive request') as Record<string, any>
          expect(archiveRequest?.sessionId).toBe(created.sessionId)
          expect(archiveRequest).not.toHaveProperty('stopActivity')
          expect(dispatched.filter(method => method === 'session/cancel' || method === 'session/stop' || method === 'job/kill'),
            'an active archive refusal must not auto-stop the Session').toEqual([])
          const afterRefusal = ok(await first.listWorkspaces(), 'Workspace baseline after active archive refusal')
          expect(afterRefusal.archivedSessionIds).not.toContain(created.sessionId)
          expect(existsSync(host.toolReleasePath!), 'the held tool barrier must not be auto-released').toBe(false)
          expect(durableEvents(scene, created.sessionId).some(event =>
            event.type === 'tool/result' && event.data?.message?.toolCallId === toolCall.data?.callId),
          'the held tool must have no result after the refusal').toBe(false)
          pass('archive-active-refusal', {
            kind: refusal.kind,
            code: refusal.kind === 'rejected' ? refusal.code : undefined,
            archiveDispatched: archiveBodies.length,
            stopDispatched: false,
            toolStillHeld: true,
            archivedSetContainsTarget: afterRefusal.archivedSessionIds.includes(created.sessionId),
          })
        }
        expect(host.toolReleasePath).toBeTypeOf('string')
        writeFileSync(host.toolReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const terminal = await waitForPromptTerminal(scene, created.sessionId, prompt.requestId, 'foreground prompt')
        const toolResult = await scene.waitForSessionEvent(created.sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === toolCall.data?.callId,
          'foreground tool/result')
        expect(toolResult.data?.message?.isError, JSON.stringify(toolResult.data?.message)).not.toBe(true)
        await waitFor('Native durable foreground stream', () => watched.events(),
          events => events.some(event => event.type === 'assistant/message' && eventText(event as unknown as SessionEvent).includes('foreground answer')))
        expect(watched.transientCount(), 'the real model stream reached the Native observer').toBeGreaterThan(0)
        expect(watched.failure()).toBeUndefined()
        // The real assistant settlement reaches the observer: the exact
        // attempt's transient is retired and the canonical durable
        // assistant/message stays in the window with the other entries.
        {
          const appendedAttempts = watched.changes().flatMap(change => change.kind === 'append'
            ? change.entries.filter(entry => entry.type === 'transient').map(entry => entry.event.data.attemptId)
            : [])
          expect(appendedAttempts.length, 'the real live model chunks must arrive as observed appends').toBeGreaterThan(0)
          const durableAssistant = defined(durableEvents(scene, created.sessionId).find(event =>
            event.type === 'assistant/message' && eventText(event).includes('foreground answer')), 'canonical durable assistant/message')
          const durableAssistantSeq = seqOf(durableAssistant)
          // The answer Step is the LAST transient attempt before the turn ends;
          // pair its own settlement with its canonical durable message, not the
          // earlier tool-call Step's settlement.
          const answerAttempt = defined(appendedAttempts.at(-1), 'answer-step transient attempt')
          const settlement = defined(await waitFor('real answer-step settlement change', () => watched.changes().find(change =>
            change.kind === 'settle-assistant' && change.attemptId === answerAttempt),
          change => change !== undefined, 20_000), 'real answer-step settlement change')
          assert(settlement.kind === 'settle-assistant')
          if (settlement.entry !== undefined) {
            assert(settlement.entry.type === 'event')
            expect(settlement.entry.event.type).toBe('assistant/message')
            expect(settlement.entry.event.seq).toBe(durableAssistantSeq)
            expect(JSON.stringify(settlement.entry.event.data)).toBe(JSON.stringify(durableAssistant.data))
          }
          const settledView = defined(await waitFor('settled Native window', () => watched.latest(),
            view => view !== undefined && !view.window.entries.some(entry => entry.type === 'transient'
              && entry.event.data.attemptId === answerAttempt)), 'settled Native window')
          expect(settledView.window.entries.filter(entry => entry.type === 'event' && entry.event.seq === durableAssistantSeq),
            'the settled cut carries exactly one canonical durable assistant/message').toHaveLength(1)
          expect(settledView.window.entries.some(entry => entry.type === 'event'
            && entry.event.type === 'user/message'
            && (entry.event.data as { source?: { rpcId?: string } }).source?.rpcId === prompt.requestId),
          'the settlement must preserve the user message').toBe(true)
          expect(settledView.window.entries.some(entry => entry.type === 'event' && entry.event.seq === seqOf(toolCall)),
            'the settlement must preserve the earlier tool-call entry').toBe(true)
          pass('real-assistant-settlement', {
            attemptId: settlement.attemptId,
            settlementCarriesEntry: settlement.entry !== undefined,
            settlementKind: settlement.kind,
            durableAssistantSeq,
            durableAssistantType: 'assistant/message',
            answerStepAttempts: appendedAttempts,
            transientRetired: true,
            userMessagePreserved: true,
            toolCallPreserved: true,
            appendedTransients: appendedAttempts.length,
          })
        }
        // A second ordinary prompt gives the cold idle wait two committed
        // assistant records on one producer Session.
        const secondPrompt = accepted(await sibling.prompt({ content: [{ type: 'text', text: 'native foreground second' }] }), 'second foreground prompt')
        const secondTerminal = await waitForPromptTerminal(scene, created.sessionId, secondPrompt.requestId, 'second foreground prompt')
        const assistantSeqs = durableEvents(scene, created.sessionId)
          .filter(event => event.type === 'assistant/message' && eventText(event).includes('foreground answer'))
          .map(seqOf)
        expect(assistantSeqs.length, 'two committed assistant records are required for the idle wait window').toBeGreaterThanOrEqual(2)
        const presetBeforeLocked = ok(await first.readConfiguration(created.sessionId), 'configuration before locked preset').agentPreset
        expect(await sibling.selectPreset('minimal')).toMatchObject({ kind: 'rejected', code: 'agent-preset/locked' })
        expect(ok(await first.readConfiguration(created.sessionId), 'configuration after locked preset').agentPreset).toBe(presetBeforeLocked)

        // A2: after the second real terminal the target is idle. A real Host
        // pin command produces a non-empty pin set; the SDK archive keeps the
        // Workspace membership, drops the pin and does not physically delete.
        {
          const pinned = await sibling.command({ line: '/native-archive-test-pin' })
          expect(pinned.kind, resultSummary(pinned)).toBe('completed')
          const pinProof = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
            event => event.kind === 'native-archive-test-pin' && event.sessionId === created.sessionId,
            'native PR3 pin registry proof')
          expect(pinProof.pinnedSessionIds).toContain(created.sessionId)
          const baselineWithPin = ok(await first.listWorkspaces(), 'Workspace baseline with real pin')
          expect(baselineWithPin.pinnedSessionIds).toContain(created.sessionId)
          const beforeMembership = defined(baselineWithPin.items.find(row => row.workspaceId === created.workspaceId),
            'Archive target Workspace membership').sessionIds
          const durableBefore = durableEvents(scene, created.sessionId)
          const assistantIdsBefore = durableBefore.filter(event => event.type === 'assistant/message')
            .map(event => (event.data as Record<string, any> | undefined)?.id)
          const assistantSeqsBefore = durableBefore.filter(event => event.type === 'assistant/message').map(seqOf)
          expect(assistantIdsBefore.length).toBeGreaterThanOrEqual(2)

          const archiveBodies: Array<Record<string, any>> = []
          const archiveFetch = globalThis.fetch
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) === 'workspace/archiveSession' && typeof init?.body === 'string') {
              archiveBodies.push(JSON.parse(init.body) as Record<string, any>)
            }
            return await archiveFetch(input, init)
          }
          let archived: Awaited<ReturnType<NativeClient['setSessionArchived']>>
          try {
            archived = await first.setSessionArchived(created.sessionId, true)
          } finally {
            globalThis.fetch = archiveFetch
          }
          expect(archived.kind, resultSummary(archived)).toBe('committed')
          assert(archived.kind === 'committed')
          expect(archiveBodies, 'archive dispatches exactly one official call').toHaveLength(1)
          const archiveRequest = defined(archiveBodies[0]?.payload?.args?.request, 'real archive request') as Record<string, any>
          expect(archiveRequest?.sessionId).toBe(created.sessionId)
          expect(archiveRequest).not.toHaveProperty('stopActivity')
          expect(archived.value.archivedSessionIds).toContain(created.sessionId)
          const archivedBaseline = ok(await first.listWorkspaces(), 'Workspace baseline after archive')
          expect(archivedBaseline.archivedSessionIds).toContain(created.sessionId)
          expect(archivedBaseline.pinnedSessionIds).not.toContain(created.sessionId)
          const archivedMembership = defined(archivedBaseline.items.find(row => row.workspaceId === created.workspaceId),
            'Archived target Workspace membership')
          expect(archivedMembership.sessionIds).toEqual(beforeMembership)
          expect(archivedMembership.sessionIds).toContain(created.sessionId)
          const archivedRead = ok(await first.readSession(created.sessionId, { maxMessages: 20 }), 'archived Session durable read')
          const archivedEvents = archivedRead.records.filter(entry => entry.type === 'event').map(entry => entry.event)
          expect(archivedEvents.some(event => assistantIdsBefore.includes((event.data as Record<string, any> | undefined)?.id)),
            'archive retains the original durable assistant messages').toBe(true)
          expect(archivedEvents.filter(event => event.type === 'assistant/message').map(event => event.seq))
            .toEqual(expect.arrayContaining(assistantSeqsBefore))
          expect(sibling.snapshot().kind, 'the SDK never auto-closes the existing owner').toBe('ok')

          const unarchiveBodies: Array<Record<string, any>> = []
          const unarchiveFetch = globalThis.fetch
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) === 'workspace/unarchiveSession' && typeof init?.body === 'string') {
              unarchiveBodies.push(JSON.parse(init.body) as Record<string, any>)
            }
            return await unarchiveFetch(input, init)
          }
          let unarchived: Awaited<ReturnType<NativeClient['setSessionArchived']>>
          let idempotent: Awaited<ReturnType<NativeClient['setSessionArchived']>>
          try {
            unarchived = await first.setSessionArchived(created.sessionId, false)
            idempotent = await first.setSessionArchived(created.sessionId, false)
          } finally {
            globalThis.fetch = unarchiveFetch
          }
          expect(unarchived.kind, resultSummary(unarchived)).toBe('committed')
          assert(unarchived.kind === 'committed')
          expect(unarchived.value.archivedSessionIds).not.toContain(created.sessionId)
          expect(idempotent.kind, resultSummary(idempotent)).toBe('committed')
          assert(idempotent.kind === 'committed')
          expect(unarchiveBodies, 'both explicit unarchive calls reach the Host').toHaveLength(2)
          const restoredBaseline = ok(await first.listWorkspaces(), 'Workspace baseline after unarchive')
          expect(restoredBaseline.archivedSessionIds).not.toContain(created.sessionId)
          expect(restoredBaseline.pinnedSessionIds).not.toContain(created.sessionId)
          const restoredMembership = defined(restoredBaseline.items.find(row => row.workspaceId === created.workspaceId),
            'Restored target Workspace membership')
          expect(restoredMembership.sessionIds).toEqual(beforeMembership)

          const beforeMissing = ok(await first.listWorkspaces(), 'Workspace baseline before missing archive')
          const missing = await first.setSessionArchived('session-native-pr3-missing', true)
          expect(missing.kind, resultSummary(missing)).toBe('rejected')
          expect(missing.kind === 'rejected' ? missing.code : undefined).toBe('session/not-found')
          const afterMissing = ok(await first.listWorkspaces(), 'Workspace baseline after missing archive')
          expect(afterMissing).toEqual(beforeMissing)
          pass('archive-unarchive-durable', {
            sessionId: created.sessionId,
            pinSet: pinProof.pinnedSessionIds,
            archivedSet: archived.value.archivedSessionIds,
            membershipPreserved: true,
            pinRemoved: !archivedBaseline.pinnedSessionIds.includes(created.sessionId),
            durableAssistantIds: assistantIdsBefore.length,
            durableAssistantSeqs: assistantSeqsBefore,
            archivedReadRecords: archivedRead.records.length,
            unarchiveCalls: unarchiveBodies.length,
            idempotentKind: idempotent.kind,
            missingCode: missing.kind === 'rejected' ? missing.code : undefined,
            unchangedAfterMissing: true,
          })

          // A3: a real Host archive whose HTTP response is observed and then
          // lost settles unknown; a fresh baseline proves the durable effect
          // and an explicit unarchive restores the scene.
          const baselineBeforeLoss = ok(await first.listWorkspaces(), 'Workspace baseline before lost archive ACK')
          expect(baselineBeforeLoss.archivedSessionIds).not.toContain(created.sessionId)
          let actualArchiveSet: readonly string[] | undefined
          let lossArchiveDispatches = 0
          const lossyFetch = globalThis.fetch
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) !== 'workspace/archiveSession') return await lossyFetch(input, init)
            lossArchiveDispatches += 1
            const response = await lossyFetch(input, init)
            return await rewriteRemoteResponse(response, payload => {
              assert(payload.result?.ok === true)
              actualArchiveSet = Array.isArray(payload.result.value?.archivedSessionIds)
                ? [...payload.result.value.archivedSessionIds as string[]]
                : undefined
              throw new Error('native PR3 controlled archive ACK loss')
            })
          }
          let lost: Awaited<ReturnType<NativeClient['setSessionArchived']>>
          try {
            lost = await first.setSessionArchived(created.sessionId, true)
          } finally {
            globalThis.fetch = lossyFetch
          }
          expect(lost.kind, resultSummary(lost)).toBe('unknown')
          expect(lossArchiveDispatches, 'a lost-ACK archive dispatches exactly once').toBe(1)
          expect(actualArchiveSet, 'the observed Host response carried the real archive set').toBeDefined()
          expect(actualArchiveSet).toContain(created.sessionId)
          const baselineAfterLoss = ok(await first.listWorkspaces(), 'Workspace baseline after lost archive ACK')
          expect(baselineAfterLoss.archivedSessionIds).toContain(created.sessionId)
          const restoredAfterLoss = committed(await first.setSessionArchived(created.sessionId, false), 'restore target after lost archive ACK')
          expect(restoredAfterLoss.archivedSessionIds).not.toContain(created.sessionId)
          const baselineRestored = ok(await first.listWorkspaces(), 'Workspace baseline after lost-ACK restore')
          expect(baselineRestored.archivedSessionIds).not.toContain(created.sessionId)
          expect(baselineRestored.pinnedSessionIds).not.toContain(created.sessionId)
          pass('archive-lost-ack', {
            kind: lost.kind,
            dispatches: lossArchiveDispatches,
            observedResponseArchiveSet: actualArchiveSet,
            freshBaselineArchived: true,
            restored: true,
          })
        }

        const configured = await createSession(scene, first, 'config')
        const rosterBeforeDiscovery = ok(await first.listSessions(), 'Session roster before Workspace discovery')
        const discoveredWorkspaces = ok(await first.listWorkspaces(), 'Workspace discovery after two registrations')
        const rosterAfterDiscovery = ok(await first.listSessions(), 'Session roster after Workspace discovery')
        expect(rosterAfterDiscovery.map(row => row.sessionId)).toEqual(rosterBeforeDiscovery.map(row => row.sessionId))
        const basicWorkspace = defined(discoveredWorkspaces.items.find(row => row.workspaceId === created.workspaceId), 'basic Workspace receipt in baseline')
        const configWorkspace = defined(discoveredWorkspaces.items.find(row => row.workspaceId === configured.workspaceId), 'config Workspace receipt in baseline')
        expect(basicWorkspace).toEqual({
          workspaceId: created.workspaceId,
          path: created.workspacePath,
          title: created.workspaceTitle,
          sessionIds: [created.sessionId],
        })
        expect(configWorkspace).toEqual({
          workspaceId: configured.workspaceId,
          path: configured.workspacePath,
          title: configured.workspaceTitle,
          sessionIds: [configured.sessionId],
        })
        expect(basicWorkspace.sessionIds).not.toContain(configured.sessionId)
        expect(configWorkspace.sessionIds).not.toContain(created.sessionId)
        const selectedWorkspace = defined(discoveredWorkspaces.items[1], 'second listed Workspace selected by official id')
        expect([created.workspaceId, configured.workspaceId]).toContain(selectedWorkspace.workspaceId)
        const selectedCreated = committed(await first.createSession({ workspaceId: selectedWorkspace.workspaceId, agentPreset: 'standard' }), 'createSession in discovered Workspace')
        const afterSelectedCreate = ok(await first.listWorkspaces(), 'Workspace discovery after selected create')
        const selectedAfterCreate = defined(afterSelectedCreate.items.find(row => row.workspaceId === selectedWorkspace.workspaceId), 'selected Workspace after create')
        const otherWorkspaceId = selectedWorkspace.workspaceId === created.workspaceId ? configured.workspaceId : created.workspaceId
        const otherAfterCreate = defined(afterSelectedCreate.items.find(row => row.workspaceId === otherWorkspaceId), 'other Workspace after selected create')
        expect(selectedAfterCreate.sessionIds).toContain(selectedCreated.sessionId)
        expect(otherAfterCreate.sessionIds).not.toContain(selectedCreated.sessionId)
        expect(otherAfterCreate.sessionIds).toEqual(discoveredWorkspaces.items.find(row => row.workspaceId === otherWorkspaceId)?.sessionIds)
        const models = ok(await first.modelCatalog(), 'model catalog')
        const presets = ok(await first.listPresets(), 'preset roster')
        const permissions = ok(await first.permissionCatalog(), 'permission catalog')
        expect(models.groups.some(group => group.id === 'c1-qualification')).toBe(true)
        expect(presets.presets.some(preset => preset.id === 'standard')).toBe(true)
        expect(permissions.options.some(option => option.value === 'read-only')).toBe(true)
        {
          const originalFetch = globalThis.fetch
          const calls = { modelCatalog: 0, presetRoster: 0, permissionCatalog: 0 }
          globalThis.fetch = async (input, init) => {
            const method = methodOf(init)
            if (method === 'session/modelCatalog') calls.modelCatalog += 1
            else if (method === 'agentPresets/list') calls.presetRoster += 1
            else if (method === 'permissionPresets/catalog') calls.permissionCatalog += 1
            return await originalFetch(input, init)
          }
          try {
            const isolatedModels = ok(await first.modelCatalog(), 'isolated model catalog')
            expect(isolatedModels.groups.some(group => group.id === 'c1-qualification')).toBe(true)
            expect(calls).toEqual({ modelCatalog: 1, presetRoster: 0, permissionCatalog: 0 })
            const isolatedPresets = ok(await first.listPresets(), 'isolated preset roster')
            expect(isolatedPresets.presets.some(preset => preset.id === 'standard')).toBe(true)
            expect(calls).toEqual({ modelCatalog: 1, presetRoster: 1, permissionCatalog: 0 })
            const isolatedPermissions = ok(await first.permissionCatalog(), 'isolated permission catalog')
            expect(isolatedPermissions.options.some(option => option.value === 'read-only')).toBe(true)
            expect(calls).toEqual({ modelCatalog: 1, presetRoster: 1, permissionCatalog: 1 })
          } finally {
            globalThis.fetch = originalFetch
          }
        }
        {
          const originalFetch = globalThis.fetch
          let delivered = 0
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) !== 'permissionPresets/catalog') return await originalFetch(input, init)
            delivered += 1
            await originalFetch(input, init)
            throw new Error('permission catalog response delivery failed')
          }
          try {
            expect(ok(await first.modelCatalog(), 'model catalog after permission delivery failure')
              .groups.some(group => group.id === 'c1-qualification')).toBe(true)
            expect(ok(await first.listPresets(), 'preset roster after permission delivery failure')
              .presets.some(preset => preset.id === 'standard')).toBe(true)
            const failedPermission = await first.permissionCatalog()
            expect(failedPermission.kind, resultSummary(failedPermission)).toBe('unavailable')
            expect(failedPermission).not.toHaveProperty('value')
            expect(delivered, 'one failing permission delivery must not be retried').toBe(1)
          } finally {
            globalThis.fetch = originalFetch
          }
        }
        const commands = ok(await configured.session.commands(), 'commands')
        expect(commands.some(command => command.name === 'plan')).toBe(true)
        expect(commands.some(command => command.name === 'footer')).toBe(false)
        {
          const originalFetch = globalThis.fetch
          const commandLines: string[] = []
          let promptDispatches = 0
          globalThis.fetch = async (input, init) => {
            const method = methodOf(init)
            if (method === 'session/prompt') promptDispatches += 1
            if (method === 'commands/execute') {
              const envelope = typeof init?.body === 'string' ? JSON.parse(init.body) as { payload?: { args?: { line?: unknown } } } : undefined
              commandLines.push(typeof envelope?.payload?.args?.line === 'string' ? envelope.payload.args.line : '')
            }
            return await originalFetch(input, init)
          }
          try {
            const runsBefore = durableEvents(scene, configured.sessionId).filter(event => event.type === 'command/run').length
            const usersBefore = durableEvents(scene, configured.sessionId).filter(event => event.type === 'user/message').length
            const unknownCommand = await configured.session.command({ line: '/native-unknown-command' })
            expect(unknownCommand.kind, resultSummary(unknownCommand)).toBe('not-matched')
            expect(commandLines).toEqual(['/native-unknown-command'])
            const tuiOnlyCommand = await configured.session.command({ line: '/footer' })
            expect(tuiOnlyCommand.kind, resultSummary(tuiOnlyCommand)).toBe('not-matched')
            expect(commandLines).toEqual(['/native-unknown-command', '/footer'])
            expect(durableEvents(scene, configured.sessionId).filter(event => event.type === 'command/run'),
              'not-matched commands log no command lifecycle').toHaveLength(runsBefore)
            const planCommand = await configured.session.command({ line: '/plan' })
            expect(planCommand.kind, resultSummary(planCommand)).toBe('completed')
            assert(planCommand.kind === 'completed')
            expect(planCommand.result.kind).toBe('success')
            expect(typeof planCommand.commandId === 'string' && planCommand.commandId !== '').toBe(true)
            expect(commandLines).toEqual(['/native-unknown-command', '/footer', '/plan'])
            const planRun = await scene.waitForSessionEvent(configured.sessionId, 0,
              event => event.type === 'command/run' && event.data?.commandId === planCommand.commandId,
              'generic /plan command/run')
            expect(planRun.data?.name).toBe('plan')
            const planDone = await scene.waitForSessionEvent(configured.sessionId, 0,
              event => event.type === 'command/done' && event.data?.commandId === planCommand.commandId,
              'generic /plan command/done')
            expect(planDone.data?.kind).toBe('success')
            expect(durableEvents(scene, configured.sessionId).filter(event => event.type === 'command/run'),
              'only the matched command logs a lifecycle pair').toHaveLength(runsBefore + 1)
            expect(durableEvents(scene, configured.sessionId).filter(event => event.type === 'user/message'),
              'a command line never becomes a user message').toHaveLength(usersBefore)
            expect(promptDispatches, 'a command line never falls back to a prompt').toBe(0)
            pass('generic-command-settlement', {
              notMatched: [unknownCommand.kind, tuiOnlyCommand.kind],
              dispatches: commandLines.length,
              commandId: planCommand.commandId,
              runSeq: seqOf(planRun),
              doneSeq: seqOf(planDone),
              promptDispatches,
            })
          } finally {
            globalThis.fetch = originalFetch
          }
        }
        await waitFor('plan active after /plan', async () => ok(await first!.readConfiguration(configured.sessionId), 'configuration').plan,
          plan => plan?.active === true)
        const effortModel = models.groups.flatMap(group => group.models).find(model => model.id === 'c1')
        expect(effortModel?.reasoning?.defaultEffort).toBe('low')
        expect(effortModel?.reasoning?.efforts.map(effort => effort.id)).toContain('high')
        const modelBeforeMissing = ok(await first.readConfiguration(configured.sessionId), 'configuration before missing model').currentModel
        expect(await configured.session.selectModel({ provider: 'c1-qualification', model: 'missing-model', reasoningEffort: 'low' }))
          .toMatchObject({ kind: 'rejected', code: 'session/model-unavailable' })
        expect(ok(await first.readConfiguration(configured.sessionId), 'configuration after missing model').currentModel).toEqual(modelBeforeMissing)
        const originalFetch = globalThis.fetch
        let policyReads = 0
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) === 'piTuiSessionPolicy/read') {
            policyReads += 1
            throw new Error('policy read must not gate an acknowledged Session mutation')
          }
          return await originalFetch(input, init)
        }
        let renamed: { readonly title: string; readonly seq: number }
        let lowEffortSelection: NativeModelSelection
        let effortSelection: NativeModelSelection
        let readOnly: NativePermissionSelection
        let workspaceWrite: NativePermissionSelection
        let planOn: NativePlanProjection
        let planOff: NativePlanProjection
        try {
          lowEffortSelection = committed(await configured.session.selectModel({
            provider: 'c1-qualification', model: 'c1', reasoningEffort: 'low',
          }), 'selectModel with low effort')
          effortSelection = committed(await configured.session.selectModel({
            provider: 'c1-qualification', model: 'c1', reasoningEffort: 'high',
          }), 'selectModel with effort')
          renamed = committed(await configured.session.rename('native renamed session'), 'rename')
          committed(await configured.session.selectPreset('standard'), 'selectPreset')
          readOnly = committed(await configured.session.selectPermissionPreset('read-only'), 'selectPermissionPreset')
          workspaceWrite = committed(await configured.session.selectPermissionPreset('workspace-write'), 'restore permission')
          planOn = committed(await configured.session.selectPlanMode(true), 'selectPlanMode true')
          planOff = committed(await configured.session.selectPlanMode(false), 'selectPlanMode false')
        } finally {
          globalThis.fetch = originalFetch
        }
        expect(policyReads, 'acknowledged mutations must not depend on the optional policy read').toBe(0)
        expect(lowEffortSelection.reasoningEffort).toBe('low')
        expect(effortSelection.reasoningEffort).toBe('high')
        expect(renamed.title).toBe('native renamed session')
        expect(readOnly.currentValue).toBe('read-only')
        expect(workspaceWrite.currentValue).toBe('workspace-write')
        expect(planOn.active).toBe(true)
        expect(planOff.active).toBe(false)
        const configuredAfter = ok(await first.readConfiguration(configured.sessionId), 'configuration after acknowledged mutations')
        expect(configuredAfter.currentModel).toEqual(effortSelection)
        expect(configuredAfter.agentPreset).toBe('standard')
        expect(configuredAfter.permissions?.currentValue).toBe('workspace-write')
        expect(configuredAfter.plan?.active).toBe(false)

        // Config and the live-only policy are independent exact reads.
        {
          const dispatch = originalFetch
          const methods: string[] = []
          globalThis.fetch = async (input, init) => {
            const method = methodOf(init)
            if (method !== undefined) methods.push(method)
            return await dispatch(input, init)
          }
          let liveConfig: NativeResultLike<NativeSessionConfiguration>
          let livePolicy: NativeResultLike<NativeSessionPolicyRead>
          let configMethods: string[]
          let policyMethods: string[]
          try {
            liveConfig = await first.readConfiguration(configured.sessionId)
            configMethods = [...methods]
            methods.length = 0
            livePolicy = await first.readSessionPolicy(configured.sessionId)
            policyMethods = [...methods]
          } finally {
            globalThis.fetch = dispatch
          }
          assert(liveConfig.kind === 'ok', resultSummary(liveConfig))
          expect(configMethods.filter(method => method === 'session/projections').length).toBe(1)
          expect(configMethods.filter(method => method === 'piTuiSessionPolicy/read').length).toBe(0)
          assert(livePolicy.kind === 'ok', resultSummary(livePolicy))
          expect(policyMethods.filter(method => method === 'piTuiSessionPolicy/read').length).toBe(1)
          expect(policyMethods.filter(method => method === 'session/projections').length).toBe(0)
          expect(livePolicy.value.kind).toBe('ready')
          expect(livePolicy.value.sessionId).toBe(configured.sessionId)
          expect([livePolicy.value.approval.state, livePolicy.value.sandbox.state]).toContain('ready')
        }

        // A lost policy reply must not erase an independent configuration success.
        {
          const dispatch = originalFetch
          let policyDispatches = 0
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) !== 'piTuiSessionPolicy/read') return await dispatch(input, init)
            policyDispatches += 1
            await dispatch(input, init)
            throw new Error('qualification: policy read delivery failed')
          }
          try {
            const config = ok(await first.readConfiguration(configured.sessionId), 'configuration during policy delivery failure')
            expect(config.title).toBe('native renamed session')
            const policy = await first.readSessionPolicy(configured.sessionId)
            expect(policy.kind, resultSummary(policy)).toBe('unavailable')
            expect(policyDispatches, 'one policy read must not be retried').toBe(1)
          } finally {
            globalThis.fetch = dispatch
          }
        }

        // An optional read method that is not mounted is unsupported, not a
        // fabricated default and not a generic transport failure.
        {
          const dispatch = originalFetch
          let rewritten = false
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) !== 'piTuiSessionPolicy/read') return await dispatch(input, init)
            return await rewriteRemoteResponse(await dispatch(input, init), payload => {
              rewritten = true
              payload.result.ok = false
              payload.result.error = {
                code: 'gateway/invocation-unavailable',
                message: 'the optional method is not mounted',
                details: {},
              }
              delete payload.result.value
            })
          }
          try {
            const policy = await first.readSessionPolicy(configured.sessionId)
            expect(rewritten).toBe(true)
            expect(policy.kind, resultSummary(policy)).toBe('unsupported')
            expect(policy.kind === 'unsupported' ? policy.code : undefined).toBe('gateway/invocation-unavailable')
          } finally {
            globalThis.fetch = dispatch
          }
        }

        // A cache hint or an absent baseline is never the exact current value.
        {
          const dispatch = originalFetch
          const controls = [
            {
              label: 'migration-required',
              rewrite: (payload: any): void => {
                payload.result.value = {
                  kind: 'migration-required',
                  values: { title: 'cached-but-not-current', agentPreset: 'cached-preset' },
                }
              },
              code: 'NATIVE_PROJECTIONS_MIGRATION_REQUIRED',
            },
            {
              label: 'absent',
              rewrite: (payload: any): void => { payload.result.value = null },
              code: 'NATIVE_PROJECTIONS_ABSENT',
            },
          ] as const
          try {
            for (const control of controls) {
              let rewritten = false
              let dispatches = 0
              globalThis.fetch = async (input, init) => {
                if (methodOf(init) !== 'session/projections') return await dispatch(input, init)
                dispatches += 1
                return await rewriteRemoteResponse(await dispatch(input, init), payload => {
                  rewritten = true
                  control.rewrite(payload)
                })
              }
              const result = await first.readConfiguration(configured.sessionId)
              expect(rewritten, `${control.label}: the rewrite seam must hit the real projection read`).toBe(true)
              expect(dispatches, `${control.label}: one projection dispatch`).toBe(1)
              expect(result.kind, `${control.label}: ${resultSummary(result)}`).toBe('unavailable')
              expect(result.kind === 'unavailable' ? result.code : undefined).toBe(control.code)
            }
          } finally {
            globalThis.fetch = dispatch
          }
        }

        await configured.session.close()
        const file = ok(await first.readFile(created.sessionId, { path: 'host-marker.txt' }), 'readFile')
        expect(Buffer.from(file.data).toString('utf8')).toBe('native-host-basic\n')

        // A real 27-turn Session produces a genuinely partial official window
        // under the default turnWindow (minMessages 50 / minTurns 2).
        {
          const long = await createSession(scene, first, 'partial-history')
          let firstUser: { readonly requestId: string; readonly seq: number } | undefined
          for (let turn = 0; turn < 27; turn += 1) {
            const marker = `native history turn ${String(turn)}`
            const result = accepted(await long.session.prompt({ content: [{ type: 'text', text: marker }] }), `history turn ${String(turn)} prompt`)
            await waitForPromptTerminal(scene, long.sessionId, result.requestId, `history turn ${String(turn)}`)
            const user = durableEvents(scene, long.sessionId)
              .find(event => event.type === 'user/message' && event.data?.source?.rpcId === result.requestId)
            firstUser ??= { requestId: result.requestId, seq: seqOf(user) }
          }
          const messages = durableEvents(scene, long.sessionId)
          const userMessages = messages.filter(event => event.type === 'user/message')
          const assistants = messages.filter(event => event.type === 'assistant/message')
          // The Host may append its own runtime/context user-role messages after
          // the author's prompt, so the turn marker is the exact lower bound.
          expect(userMessages.length).toBeGreaterThanOrEqual(27)
          expect(assistants.length, '27 real assistant messages are required').toBeGreaterThanOrEqual(27)
          expect(new Set([...userMessages, ...assistants].map(seqOf)).size,
            'at least 54 actual user/assistant messages').toBeGreaterThanOrEqual(54)
          longTarget = {
            sessionId: long.sessionId,
            oldestSeq: defined(firstUser, 'oldest real history record').seq,
            oldestRequestId: defined(firstUser, 'oldest real history request').requestId,
            newestAssistantSeq: seqOf(assistants.at(-1)),
          }
          await long.session.close()
          pass('partial-history-producer', {
            sessionId: long.sessionId,
            turns: 27,
            userMessages: userMessages.length,
            assistantMessages: assistants.length,
            oldestSeq: longTarget.oldestSeq,
            newestAssistantSeq: longTarget.newestAssistantSeq,
          })
        }

        const clientToClose = first
        const beforeClose = ok(clientToClose.status(), 'status before close')
        expect(beforeClose.sessionAccess).toBe('current')
        let closeFromStatus: Promise<void> | undefined
        let reentrantArmed = false
        const offCloseReentry = clientToClose.subscribeStatus(() => {
          if (reentrantArmed) closeFromStatus ??= clientToClose.close()
        })
        reentrantArmed = true
        const firstClose = clientToClose.close()
        expect(closeFromStatus).toBe(firstClose)
        expect(clientToClose.close()).toBe(firstClose)
        offCloseReentry()
        await firstClose
        const terminalStatus = ok(clientToClose.status(), 'terminal status after close')
        expect(terminalStatus.transport).toBe('closed')
        expect(terminalStatus.sessionAccess).toBe('closed')
        expect(terminalStatus.pendingInteractions).toBe(0)
        expect(terminalStatus.generationId).toBeUndefined()
        {
          const closedFetch = globalThis.fetch
          let closedDispatches = 0
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) !== undefined) closedDispatches += 1
            return await closedFetch(input, init)
          }
          try {
            expect((await clientToClose.readSessionState(created.sessionId)).kind).toBe('closed')
            expect((await clientToClose.readSessionInfo(created.sessionId)).kind).toBe('closed')
            expect(closedDispatches, 'a closed root must not dispatch a passive read').toBe(0)
          } finally {
            globalThis.fetch = closedFetch
          }
        }
        reattachMux = await installNativeMuxControl(nativeEntry,
          defined(host.ready.localHost.origin, 'Native business Host origin'), { observeEndpoints: ['session/follow'] })
        second = await attach(scene, host)
        const reattached = ok(second.status(), 'reattach status')
        expect(reattached.sessionAccess).toBe('current')
        expect(reattached.identity.instanceId).toBe(identity.instanceId)
        const reread = ok(await second.readSession(created.sessionId, { maxMessages: 20 }), 'reattach cold read')
        expect(reread.records.some(entry => entry.type === 'event' && entry.event.type === 'user/message')).toBe(true)
        coldTarget = {
          sessionId: created.sessionId,
          configuredSessionId: configured.sessionId,
          workspaceId: created.workspaceId,
          workspacePath: created.workspacePath,
          promptMarker: 'native foreground tool',
          promptRequestId: prompt.requestId,
          promptMessageId: String(terminal.messageId),
          promptTurn: Number(terminal.turn),
          createdTitle: 'native cold session',
          configuredTitle: 'native renamed session',
          assistantSeqs,
          files: {
            binaryPath,
            binaryBytes,
            baseFilePath,
            siblingPath,
            siblingBytes,
            outsidePath,
            outsideRelative,
            outsideBytes,
          },
        }
        {
          const long = defined(longTarget, 'partial history producer target')
          const mux = defined(reattachMux, 'Native business mux control')
          let longOpened: NativeSession | undefined
          try {
            longOpened = ok(await second.openSession(long.sessionId), 'partial history Session open')
            const longFollow = defined(await waitFor('partial history exact follow opening', () => mux.rows().find(row =>
              row.value.type === 'snapshot' && row.value.header?.id === long.sessionId
              && mux.opens().some(open => open.socket === row.socket && open.streamId === row.streamId && open.endpoint === 'session/follow')),
            row => row !== undefined, 20_000), 'partial history exact follow opening')
            const partialSnapshot = ok(longOpened.snapshot(), 'partial history snapshot')
            expect(partialSnapshot.historyWasPartial).toBe(true)
            const views: Array<NativeResultLike<NativeSessionView>> = []
            const off = longOpened.subscribe(result => { views.push(result) })
            const baseline = defined(await waitFor('partial history baseline', () => views.at(-1),
              result => result?.kind === 'ok'), 'partial history baseline')
            assert(baseline.kind === 'ok')
            expect(baseline.value.window.change).toEqual({ kind: 'baseline' })
            expect(baseline.value.window.hasMore).toBe(true)
            const baselineEntries = baseline.value.window.entries
            const baselineSeqs = baselineEntries.filter(entry => entry.type === 'event').map(entry => entry.event.seq)
            const oldestBaselineSeq = defined(baselineSeqs[0], 'oldest real baseline sequence')
            expect(baselineSeqs).not.toContain(long.oldestSeq)
            const durableSeqs = durableEvents(scene, long.sessionId)
              .filter(event => typeof event.seq === 'number').map(seqOf)
            expect(durableSeqs.some(seq => seq < oldestBaselineSeq), 'the cut must have real older records').toBe(true)
            let before = oldestBaselineSeq
            let oldestRead: number | undefined
            for (let page = 0; page < 3 && oldestRead === undefined; page += 1) {
              const older = ok(await second.readSession(long.sessionId, { maxMessages: 50, beforeSeq: before }),
                `older real history page ${String(page)}`)
              const pageSeqs = older.records.filter(entry => entry.type === 'event').map(entry => entry.event.seq)
              if (pageSeqs.includes(long.oldestSeq)) oldestRead = long.oldestSeq
              const oldestPageSeq = pageSeqs[0]
              if (oldestPageSeq === undefined || oldestPageSeq === before) break
              before = oldestPageSeq
            }
            expect(oldestRead, 'the older real record must be readable through the passive page').toBe(long.oldestSeq)
            expect(ok(longOpened.snapshot(), 'sticky partial after reading older records').historyWasPartial).toBe(true)

            // One real next item on this exact open Session stream is delivered
            // as the official gateway terminal-error envelope. This is delivery
            // fault injection, not a Host-originated natural failure.
            const streamId = longFollow.streamId
            const socket = longFollow.socket
            const generationBeforeFailure = ok(second.status(), 'status before the delivered stream failure').generationId
            mux.replaceNextItem(socket, streamId, {
              type: 'error',
              streamId,
              error: { code: 'gateway/internal', message: 'NS-3 controlled terminal stream failure', details: {} },
            })
            const failingPrompt = accepted(await longOpened.prompt({ content: [{ type: 'text', text: 'native stream failure turn' }] }), 'stream failure prompt')
            const failed = defined(await waitFor('terminal stream failure observation', () => views.at(-1),
              result => result?.kind === 'ok' && result.value.snapshot.openState === 'error', 30_000), 'terminal stream failure observation')
            assert(failed.kind === 'ok')
            expect(failed.value.snapshot.openError).toEqual({
              code: 'gateway/internal',
              message: 'NS-3 controlled terminal stream failure',
            })
            expect(failed.value.window.change.kind).not.toBe('settle-assistant')
            expect(failed.value.window.entries).toBe(baselineEntries)
            expect(failed.value.snapshot.historyWasPartial).toBe(true)
            const failedSnapshot = ok(longOpened.snapshot(), 'terminal stream failure snapshot')
            expect(failedSnapshot.openState).toBe('error')
            expect(failedSnapshot.openError?.code).toBe('gateway/internal')
            expect(failedSnapshot.historyWasPartial).toBe(true)
            expect(mux.replacedFrames()).toHaveLength(1)
            const statusAfterFailure = ok(second.status(), 'status after the delivered stream failure')
            expect(statusAfterFailure.generationId, 'a terminal Session stream error is not a Connection replacement').toBe(generationBeforeFailure)
            expect(statusAfterFailure.transport).toBe('connected')
            expect(statusAfterFailure.sessionAccess).toBe('current')
            const healthy = ok(await second.readSession(long.sessionId, { maxMessages: 5 }), 'healthy passive read after stream failure')
            expect(healthy.records.length).toBeGreaterThan(0)
            expect(ok(await second.listSessions(), 'healthy root roster after stream failure')
              .some(row => row.sessionId === long.sessionId)).toBe(true)
            await waitForPromptTerminal(scene, long.sessionId, failingPrompt.requestId, 'stream failure turn')
            expect(durableEvents(scene, long.sessionId).filter(event => event.type === 'user/message'
              && event.data?.source?.rpcId === failingPrompt.requestId)).toHaveLength(1)
            off()
            pass('stream-failure-and-sticky-partial', {
              sessionId: long.sessionId,
              oldestSeq: long.oldestSeq,
              oldestRequestId: long.oldestRequestId,
              newestAssistantSeq: long.newestAssistantSeq,
              baselineRevision: baseline.value.window.revision,
              baselineHasMore: baseline.value.window.hasMore,
              oldestBaselineSeq,
              cutEntryCount: baselineEntries.length,
              readableOlderRecord: true,
              stickyPartialAfterRead: true,
              streamId,
              replacedOriginalType: mux.replacedFrames()[0]?.originalType,
              openState: failed.value.snapshot.openState,
              openError: failed.value.snapshot.openError,
              sameRootGeneration: statusAfterFailure.generationId === generationBeforeFailure,
              previousCutPreserved: true,
              noFakeSettlement: true,
              healthyRootRead: true,
              hostTerminalRequestId: failingPrompt.requestId,
              deliveryFaultInjection: true,
            })
          } finally {
            await longOpened?.close()
          }
        }

        watched.release()
        await sibling.close()
        pass('session-close-and-cold-reattach', {
          identity,
          generationId: reattached.generationId,
          beforeCloseSessionAccess: beforeClose.sessionAccess,
          terminalStatus,
          reattachedRereadRecords: reread.records.length,
        })
        pass('session-handles-history-config-commands-file', {
          sessionId: created.sessionId,
          workspacePath: created.workspacePath,
          terminal,
          toolCallId: toolCall.data?.callId,
          toolResultSeq: seqOf(toolResult),
          catalogs: {
            models: models.routableProviders,
            presets: presets.presets.map(preset => preset.id),
            permissionDefault: permissions.defaultPreset,
            independentDispatch: true,
            permissionFailure: 'unavailable',
          },
          genuineRefusals: { lockedPreset: 'agent-preset/locked', missingModel: 'session/model-unavailable' },
        })
        pass('workspace-discovery-and-selected-create', {
          initialWorkspaceCount: initialWorkspaces.items.length,
          discoveredWorkspaceIds: discoveredWorkspaces.items.map(row => row.workspaceId),
          selectedWorkspaceId: selectedWorkspace.workspaceId,
          selectedSessionId: selectedCreated.sessionId,
          selectedMembership: selectedAfterCreate.sessionIds,
          otherMembership: otherAfterCreate.sessionIds,
        })
      } finally {
        try {
          await first?.close()
        } finally {
          try {
            await second?.close()
          } finally {
            try {
              reattachMux?.releaseHeld()
              reattachMux?.dispose()
            } finally {
              await scene.stopHost(host)
            }
          }
        }
      }
    }

    // Independent Session facts arrive before the held journal, and one-shot list reads never reuse a stale success.
    {
      const host = await scene.startHost({ scenario: 'long-turn' })
      const origin = defined(host.ready.localHost.origin, 'Native Host origin')
      const expectedHost = new URL(origin).host
      let client: NativeClient | undefined
      let mux: NativeMuxControl | undefined
      try {
        mux = await installNativeMuxControl(nativeEntry, origin, { holdEndpoint: 'session/follow', observeEndpoints: ['session/follow'] })
        client = await attach(scene, host)
        const cold = defined(coldTarget, 'basic producer Session facts')
        // Both exact persisted targets participate in the lifecycle witness:
        // the read target and the target of the configuration read.
        const coldTargetIds = [cold.sessionId, cold.configuredSessionId] as const
        const coldAgentEvents = (): Record<string, any>[] => fixtureHelpers.readC1WorkEvents(host.workloadRoot!)
          .filter(event => event.kind === 'agent-created' && coldTargetIds.includes(event.agentId))
        expect(coldAgentEvents(), 'the persisted cold Sessions must not have a live Agent yet').toHaveLength(0)

        // Passive reads never open, retain or activate the cold Session.
        const coldRoster = ok(await client.listSessions(), 'cold raw Session roster')
        const coldRow = defined(coldRoster.find(row => row.sessionId === cold.sessionId), 'cold Session row')
        expect(coldRow.agentAvailable).toBe(false)
        expect(coldRow.cwd).toBe(cold.workspacePath)
        expect(coldRow.title, 'the persisted listing keeps the committed title hint').toBe(cold.createdTitle)
        const coldConfiguredRow = defined(coldRoster.find(row => row.sessionId === cold.configuredSessionId), 'cold configured Session row')
        expect(coldConfiguredRow.agentAvailable).toBe(false)

        const coldSearch = ok(await client.searchSessions(cold.promptMarker), 'cold Session content search')
        expect(coldSearch.items).toContainEqual(expect.objectContaining({ sessionId: cold.sessionId }))
        expect(coldSearch.items.find(item => item.sessionId === cold.sessionId)?.snippet).toContain(cold.promptMarker)
        expect(coldSearch.items.length).toBeLessThanOrEqual(20)
        const coldSearchMiss = ok(await client.searchSessions(`no-such-native-marker-${Date.now()}`), 'cold Session search miss')
        expect(coldSearchMiss.items).toEqual([])
        expect(coldSearchMiss.hasMore).toBe(false)

        const coldInfo = ok(await client.readSessionInfo(cold.sessionId), 'cold one-shot Session info')
        expect(coldInfo.sessionId).toBe(cold.sessionId)
        expect(coldInfo.cwd).toBe(cold.workspacePath)
        expect(coldInfo.isSeeded).toBe(false)
        expect(coldInfo.origin).toBeUndefined()
        expect(coldInfo.createdAt).toBeGreaterThan(0)

        const coldState = ok(await client.readSessionState(cold.sessionId), 'cold Session state')
        expect(coldState.active).toBe(false)
        expect(coldState.running).toBe(false)
        expect(coldState.queue).toBeNull()
        expect(coldState.pendingInput).toEqual([])
        expect(Number.isSafeInteger(coldState.cursor)).toBe(true)

        const coldHistory = ok(await client.readSession(cold.sessionId, { maxMessages: 20 }), 'cold root history')
        expect(coldHistory.records.some(entry => entry.type === 'event'
          && entry.event.type === 'user/message'
          && eventText(entry.event as unknown as SessionEvent) === cold.promptMarker)).toBe(true)
        const coldHistorySeqs = coldHistory.records.filter(entry => entry.type === 'event').map(entry => entry.event.seq)
        for (const assistantSeq of cold.assistantSeqs) expect(coldHistorySeqs).toContain(assistantSeq)

        // Cold File reads go straight to the official Host workspace byte
        // service: no Client path/stat, no Session open/retain and no history
        // page or follow stream.
        {
          const followOpensBeforeFiles = mux.opens().filter(open => open.endpoint === 'session/follow').length
          const originalFetch = globalThis.fetch
          const dispatched: string[] = []
          globalThis.fetch = async (input, init) => {
            const method = methodOf(init)
            if (method !== undefined) dispatched.push(method)
            return await originalFetch(input, init)
          }
          let full: NativeCancellableReadResult<NativeFileBytes> | undefined
          let range: NativeCancellableReadResult<NativeFileBytes> | undefined
          let eofWindow: NativeCancellableReadResult<NativeFileBytes> | undefined
          let baseFile: NativeCancellableReadResult<NativeFileBytes> | undefined
          let outsideAbsolute: NativeCancellableReadResult<NativeFileBytes> | undefined
          let outsideRelative: NativeCancellableReadResult<NativeFileBytes> | undefined
          let missing: NativeCancellableReadResult<NativeFileBytes> | undefined
          let preAborted: NativeCancellableReadResult<NativeFileBytes> | undefined
          try {
            full = await client.readFile(cold.sessionId, { path: cold.files.binaryPath })
            range = await client.readFile(cold.sessionId, {
              path: cold.files.binaryPath,
              range: { offset: 2, length: 5 },
            })
            eofWindow = await client.readFile(cold.sessionId, {
              path: cold.files.binaryPath,
              range: { offset: cold.files.binaryBytes.byteLength - 2 },
            })
            baseFile = await client.readFile(cold.sessionId, {
              path: 'native-sibling.bin',
              baseFile: cold.files.baseFilePath,
            })
            outsideAbsolute = await client.readFile(cold.sessionId, { path: cold.files.outsidePath })
            outsideRelative = await client.readFile(cold.sessionId, { path: cold.files.outsideRelative })
            missing = await client.readFile(cold.sessionId, { path: 'files/no-such-native-resource.bin' })
            const pre = new AbortController()
            pre.abort(new Error('qualification: pre-aborted file read'))
            preAborted = await client.readFile(cold.sessionId, { path: cold.files.binaryPath, signal: pre.signal })
          } finally {
            globalThis.fetch = originalFetch
          }
          const fullRead = ok(defined(full, 'cold binary full read'), 'cold binary full read')
          expect(realpathSync(fullRead.absolutePath)).toBe(realpathSync(join(cold.workspacePath, cold.files.binaryPath)))
          expect(Buffer.from(fullRead.data).equals(Buffer.from(cold.files.binaryBytes))).toBe(true)
          expect(fullRead.bytes).toBe(cold.files.binaryBytes.byteLength)
          expect(fullRead.offset).toBe(0)
          expect(fullRead.eof).toBe(true)
          expect(typeof fullRead.version).toBe('string')
          expect(fullRead.version.length).toBeGreaterThan(0)
          const rangeRead = ok(defined(range, 'cold binary range read'), 'cold binary range read')
          expect(Buffer.from(rangeRead.data).equals(Buffer.from(cold.files.binaryBytes.subarray(2, 7)))).toBe(true)
          expect(rangeRead.offset).toBe(2)
          expect(rangeRead.eof).toBe(false)
          expect(rangeRead.version).toBe(fullRead.version)
          const eofRead = ok(defined(eofWindow, 'cold binary EOF window'), 'cold binary EOF window')
          expect(Buffer.from(eofRead.data).equals(Buffer.from(cold.files.binaryBytes.subarray(-2)))).toBe(true)
          expect(eofRead.eof).toBe(true)
          const baseRead = ok(defined(baseFile, 'cold baseFile relative read'), 'cold baseFile relative read')
          expect(Buffer.from(baseRead.data).equals(Buffer.from(cold.files.siblingBytes))).toBe(true)
          expect(realpathSync(baseRead.absolutePath)).toBe(realpathSync(join(cold.workspacePath, cold.files.siblingPath)))
          const outsideRead = ok(defined(outsideAbsolute, 'cold outside absolute read'), 'cold outside absolute read')
          expect(Buffer.from(outsideRead.data).equals(Buffer.from(cold.files.outsideBytes))).toBe(true)
          expect(realpathSync(outsideRead.absolutePath)).toBe(realpathSync(cold.files.outsidePath))
          const outsideRelativeRead = ok(defined(outsideRelative, 'cold outside relative read'), 'cold outside relative read')
          expect(Buffer.from(outsideRelativeRead.data).equals(Buffer.from(cold.files.outsideBytes))).toBe(true)
          expect(realpathSync(outsideRelativeRead.absolutePath)).toBe(realpathSync(cold.files.outsidePath))
          const missingRead = defined(missing, 'cold missing file read')
          expect(missingRead.kind, JSON.stringify(missingRead)).toBe('rejected')
          expect(missingRead.kind === 'rejected' ? missingRead.code : undefined).toBe('workspace-file/not-found')
          expect(missingRead).not.toHaveProperty('value')
          const preAbortedRead = defined(preAborted, 'pre-aborted cold file read')
          expect(preAbortedRead.kind).toBe('not-dispatched')
          expect(dispatched.filter(method => method === 'workspaceFiles/readBytes')).toHaveLength(7)
          expect(dispatched.filter(method => method.startsWith('session/'))).toEqual([])
          expect(mux.opens().filter(open => open.endpoint === 'session/follow').length,
            'cold File reads must not open a history follow').toBe(followOpensBeforeFiles)
          expect(coldAgentEvents(), 'cold File reads must not activate an Agent').toHaveLength(0)
          pass('cold-file-resource-read', {
            sessionId: cold.sessionId,
            full: { bytes: fullRead.bytes, offset: fullRead.offset, eof: fullRead.eof, version: fullRead.version },
            range: { offset: rangeRead.offset, eof: rangeRead.eof, bytes: rangeRead.data.byteLength },
            eof: { eof: eofRead.eof, bytes: eofRead.data.byteLength },
            baseFile: baseRead.absolutePath,
            outside: outsideRead.absolutePath,
            outsideRelative: outsideRelativeRead.absolutePath,
            missing: missingRead.kind === 'rejected' ? missingRead.code : missingRead.kind,
            preAborted: preAbortedRead.kind,
            readBytesDispatches: dispatched.filter(method => method === 'workspaceFiles/readBytes').length,
            sessionDispatches: dispatched.filter(method => method.startsWith('session/')).length,
            historyFollowOpens: 0,
            agentCreatedBeforeReads: coldAgentEvents().length,
          })
        }

        const coldConfiguration = ok(await client.readConfiguration(cold.configuredSessionId), 'cold Session configuration')
        expect(coldConfiguration.title).toBe(cold.configuredTitle)
        expect(coldConfiguration.agentPreset).toBe('standard')
        expect(coldConfiguration.currentModel).toMatchObject({ provider: 'c1-qualification', model: 'c1', reasoningEffort: 'high' })

        const coldPolicy = await client.readSessionPolicy(cold.sessionId)
        expect(coldPolicy.kind, resultSummary(coldPolicy)).toBe('unavailable')
        expect(coldPolicy.kind === 'unavailable' ? coldPolicy.code : undefined).toBe('NATIVE_SESSION_NOT_LIVE')

        const coldIdle = ok(await client.waitSession(cold.sessionId, { timeoutMs: 1500, maxMessages: 1, afterSeq: -1 }), 'cold idle wait')
        expect(coldIdle.reason).toBe('idle')
        expect(coldIdle.state.active).toBe(false)
        expect(coldIdle.state.running).toBe(false)
        expect(coldIdle.state.queue).toBeNull()
        expect(coldIdle.output.truncated).toBe(true)
        expect(coldIdle.output.records.filter(entry => entry.type === 'event').map(entry => entry.event.seq))
          .toEqual([cold.assistantSeqs.at(-1)])
        const coldTail = ok(await client.waitSession(cold.sessionId, { maxMessages: 5, afterSeq: cold.assistantSeqs.at(-1) }), 'cold idle wait after the last assistant')
        expect(coldTail.reason).toBe('idle')
        expect(coldTail.output.records).toEqual([])
        expect(coldTail.output.truncated).toBe(false)
        const invalidWait = await client.waitSession(cold.sessionId, { maxMessages: 0 })
        expect(invalidWait.kind, resultSummary(invalidWait)).toBe('rejected')
        expect(invalidWait.kind === 'rejected' ? invalidWait.code : undefined).toBe('gateway/bad-request')
        await expect(client.searchSessions('   ')).rejects.toMatchObject({ code: 'NATIVE_CLIENT_INVALID_INPUT' })

        // The one-shot header is a real official follow opening: observe the
        // opening request, hold the real snapshot, then require a same-stream
        // cancellation after the header returns.
        {
          mux.arm('session/follow')
          const headerOpens = mux.opens().filter(open => open.endpoint === 'session/follow').length
          let held: NativeMuxHeldFrame | undefined
          let headerResult: NativeResultLike<NativeSessionInfo> | undefined
          try {
            const pendingHeader = client.readSessionInfo(cold.sessionId)
            held = defined(await waitFor('cold header opening held', () => mux!.heldRecords().find(record =>
              record.value.type === 'snapshot' && record.value.header?.id === cold.sessionId), record => record !== undefined, 20_000), 'held cold header snapshot')
            const headerOpen = defined(mux.opens().find(open => open.socket === held!.socket
              && open.streamId === held!.streamId && open.endpoint === 'session/follow'), 'cold header follow open')
            expect((headerOpen.payload as any)?.args?.request).toMatchObject({
              address: { kind: 'session', sessionId: cold.sessionId },
              activate: false,
              maxMessages: 1,
            })
            mux.releaseHeld()
            headerResult = await settleWithin(pendingHeader, 'cold header settlement', 30_000)
          } finally {
            mux.releaseHeld()
          }
          const settledHeader = defined(headerResult, 'cold header result')
          expect(settledHeader.kind, resultSummary(settledHeader)).toBe('ok')
          if (settledHeader.kind === 'ok') expect(settledHeader.value).toEqual(coldInfo)
          expect(mux.opens().filter(open => open.endpoint === 'session/follow').length).toBe(headerOpens + 1)
          expect(mux.cancels().some(cancel => cancel.endpoint === 'session/follow'
            && cancel.socket === held?.socket && cancel.streamId === held?.streamId), 'header follow must cancel its own stream after return').toBe(true)
        }

        // Caller cancellation after the real opening must release the stream
        // without closing the root or claiming a fabricated result.
        {
          mux.arm('session/follow')
          const abort = new AbortController()
          let held: NativeMuxHeldFrame | undefined
          let cancelled: NativeResultLike<NativeSessionInfo> | undefined
          try {
            const pendingHeader = client.readSessionInfo(cold.sessionId, { signal: abort.signal })
            held = defined(await waitFor('caller-aborted header opening held', () => mux!.heldRecords().find(record =>
              record.value.type === 'snapshot' && record.value.header?.id === cold.sessionId), record => record !== undefined, 20_000), 'caller-aborted header snapshot')
            abort.abort(new Error('qualification: caller aborted header'))
            mux.releaseHeld()
            cancelled = await settleWithin(pendingHeader, 'caller-aborted header settlement', 30_000)
          } finally {
            mux.releaseHeld()
          }
          const settledCancelled = defined(cancelled, 'caller-aborted header result')
          expect(settledCancelled.kind, resultSummary(settledCancelled)).toBe('unavailable')
          expect(settledCancelled.kind === 'unavailable' ? settledCancelled.code : undefined).toBe('NATIVE_READ_CANCELLED')
          expect(mux.cancels().some(cancel => cancel.endpoint === 'session/follow'
            && cancel.socket === held?.socket && cancel.streamId === held?.streamId), 'caller cancellation must cancel the held header stream').toBe(true)
          expect(ok(await client.listSessions(), 'root stays live after header cancellation').some(row => row.sessionId === cold.sessionId)).toBe(true)
        }

        const coldRosterAfter = ok(await client.listSessions(), 'cold raw roster after passive reads')
        expect(defined(coldRosterAfter.find(row => row.sessionId === cold.sessionId), 'cold row after reads').agentAvailable).toBe(false)
        expect(defined(coldRosterAfter.find(row => row.sessionId === cold.configuredSessionId), 'cold configured row after reads').agentAvailable).toBe(false)
        expect(ok(await client.readConfiguration(cold.configuredSessionId), 'configuration after header release').title).toBe(cold.configuredTitle)
        expect(coldAgentEvents(), 'passive reads must not activate either cold target').toHaveLength(0)
        pass('cold-passive-discovery', {
          sessionId: cold.sessionId,
          configuredSessionId: cold.configuredSessionId,
          searchItems: coldSearch.items.length,
          info: coldInfo,
          state: coldState,
          waitReason: coldIdle.reason,
          waitRecords: coldIdle.output.records.length,
          idleTruncated: coldIdle.output.truncated,
          tailTruncated: coldTail.output.truncated,
          policy: coldPolicy.kind,
          lifecycleTargets: coldTargetIds,
          agentCreatedBeforeReads: 0,
        })

        // The passive root reconciles a persisted cold Session without open,
        // retain, activation or a follow stream; caller cancellation and a
        // pre-aborted signal stay this read's own failures.
        {
          const coldFollowOpens = (): number => mux!.opens().filter(open =>
            open.endpoint === 'session/follow'
            && (open.payload as any)?.args?.request?.address?.sessionId === cold.sessionId).length
          const followsBefore = coldFollowOpens()
          const generationBefore = ok(client.status(), 'status before cold prompt resolution').generationId
          const coldResolution = resolved(await client.resolvePrompt(cold.sessionId, cold.promptRequestId, {
            maxMessages: 1,
            pageLimit: 100,
          }), 'cold passive root prompt resolution')
          expect(coldResolution).toMatchObject({
            source: 'user-message',
            requestId: cold.promptRequestId,
            messageId: cold.promptMessageId,
            turn: cold.promptTurn,
          })
          expect(coldFollowOpens(), 'a passive resolution must not open a cold Session follow').toBe(followsBefore)

          const dispatchFetch = globalThis.fetch
          let pageDispatches = 0
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) === 'session/page') pageDispatches += 1
            return await dispatchFetch(input, init)
          }
          let preAbortResult: NativePromptResolutionResult
          let cancelledResult: NativePromptResolutionResult | undefined
          let cancelledPageDispatches = 0
          const callerAbort = new AbortController()
          let secondPageHeld = false
          const secondPageGate = Promise.withResolvers<void>()
          try {
            const preAborted = new AbortController()
            preAborted.abort(new Error('qualification: pre-aborted prompt resolution'))
            preAbortResult = await client.resolvePrompt(cold.sessionId, cold.promptRequestId, {
              maxMessages: 1,
              pageLimit: 100,
              signal: preAborted.signal,
            })
            globalThis.fetch = async (input, init) => {
              if (methodOf(init) !== 'session/page') return await dispatchFetch(input, init)
              cancelledPageDispatches += 1
              const response = await dispatchFetch(input, init)
              if (cancelledPageDispatches === 2) {
                secondPageHeld = true
                await secondPageGate.promise
              }
              return response
            }
            const pending = client.resolvePrompt(cold.sessionId, cold.promptRequestId, {
              maxMessages: 1,
              pageLimit: 100,
              signal: callerAbort.signal,
            })
            await waitFor('caller-aborted resolution second page', () => secondPageHeld, value => value, 20_000)
            callerAbort.abort(new Error('qualification: caller aborted prompt resolution'))
            secondPageGate.resolve()
            cancelledResult = await settleWithin(pending, 'caller-aborted prompt resolution settlement', 30_000)
          } finally {
            secondPageGate.resolve()
            globalThis.fetch = dispatchFetch
          }
          expect(preAbortResult.kind, resultSummary(preAbortResult)).toBe('not-dispatched')
          expect(pageDispatches, 'a pre-aborted resolution must not dispatch history').toBe(0)
          const settledCancelled = defined(cancelledResult, 'caller-aborted prompt resolution')
          expect(settledCancelled.kind, resultSummary(settledCancelled)).toBe('unavailable')
          expect(settledCancelled.kind === 'unavailable' ? settledCancelled.code : undefined).toBe('NATIVE_READ_CANCELLED')
          expect(cancelledPageDispatches, 'a cancelled fixed cut must stop after its held page').toBe(2)
          expect(ok(client.status(), 'status after cancelled prompt resolution').generationId,
            'a cancelled read must not replace the root generation').toBe(generationBefore)

          const missing = await client.resolvePrompt(`native-missing-session-${Date.now()}`, 'native-missing-request')
          expect(missing).toMatchObject({ kind: 'unknown', requestId: 'native-missing-request', code: 'session/not-found' })
          pass('cold-passive-prompt-reconciliation', {
            sessionId: cold.sessionId,
            requestId: cold.promptRequestId,
            resolution: coldResolution,
            coldFollowOpens: coldFollowOpens() - followsBefore,
            preAbort: { kind: preAbortResult.kind, pageDispatches },
            callerAbort: {
              kind: settledCancelled.kind,
              pageDispatches: cancelledPageDispatches,
              code: settledCancelled.kind === 'unavailable' ? settledCancelled.code : undefined,
            },
            missingSession: missing,
            rootGenerationUnchanged: true,
          })
        }

        ok(await client.listSessions(), 'initial raw Session roster')
        const { sessionId, session, workspaceId: observationWorkspaceId } = await createSession(scene, client, 'observation')
        defined(await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'agent-created' && event.agentId === sessionId,
          'positive agent/created for the new Session'), 'positive agent/created')
        const liveRoster = ok(await client.listSessions(), 'live roster after the positive control')
        expect(defined(liveRoster.find(row => row.sessionId === sessionId), 'live Session row').agentAvailable,
          'the official list must report the positive-control Agent as available').toBe(true)
        expect(coldAgentEvents(), 'the cold target must still have no agent/created event').toHaveLength(0)
        const heldPrompt = accepted(await session.prompt({ content: [{ type: 'text', text: 'native observed held turn' }] }), 'observed held prompt')
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
          'observed held Native turn')
        const coldRosterFinal = ok(await client.listSessions(), 'cold roster after the positive control')
        expect(defined(coldRosterFinal.find(row => row.sessionId === cold.sessionId), 'final cold row').agentAvailable).toBe(false)
        expect(defined(coldRosterFinal.find(row => row.sessionId === cold.configuredSessionId), 'final configured cold row').agentAvailable).toBe(false)
        expect(coldAgentEvents(), 'the active new Session must not produce a cold-target event').toHaveLength(0)
        const views: Array<NativeResultLike<NativeSessionView>> = []
        const off = session.subscribe(result => { views.push(result) })
        const initial = defined(await waitFor('initial Native Session cut', () => views.at(-1),
          result => result?.kind === 'ok'), 'initial Native Session cut')
        assert(initial.kind === 'ok')
        expect(initial.value.window.change).toEqual({ kind: 'baseline' })
        const initialRevision = initial.value.window.revision
        const baselineEntries = initial.value.window.entries
        const heldUserSeq = seqOf(await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'user/message' && event.data?.source?.rpcId === heldPrompt.requestId,
          'held prompt durable user/message'))
        expect(baselineEntries.filter(entry => entry.type === 'event').map(entry => entry.event.seq),
          'the baseline full cut must contain the exact durable prompt').toContain(heldUserSeq)
        expect(baselineEntries.some(entry => entry.type === 'event' && entry.event.type === 'turn/start')).toBe(true)
        const viewsAtHold = views.length
        mux.arm()

        const renamed = committed(await session.rename('native observed title'), 'projection-only rename')
        expect(renamed.title).toBe('native observed title')
        const projectionObserved = defined(await waitFor('Native projection-only observation before journal delivery', () => views.at(-1),
          result => result?.kind === 'ok'
            && result.value.snapshot.running === true
            && result.value.snapshot.projections.state === 'current'
            && result.value.snapshot.projections.title === 'native observed title'), 'Native projection-only observation')
        assert(projectionObserved.kind === 'ok')
        expect(projectionObserved.value.window.revision, `journal hold missed: ${JSON.stringify({
          opens: mux.opens().map(open => open.endpoint),
          held: mux.heldCount(),
        })}`).toBe(initialRevision)
        expect(projectionObserved.value.window.change).toEqual({ kind: 'state' })
        assert(projectionObserved.value.snapshot.projections.state === 'current')
        expect(projectionObserved.value.snapshot.projections.title).toBe('native observed title')
        const projectionOnlyCallbacks = views.length - viewsAtHold
        expect(projectionOnlyCallbacks).toBeGreaterThan(0)
        for (const result of views.slice(viewsAtHold)) {
          assert(result.kind === 'ok')
          expect(result.value.snapshot.running).toBe(true)
          expect(result.value.window.revision).toBe(initialRevision)
          expect(result.value.window.change).toEqual({ kind: 'state' })
          expect(result.value.window.entries).toBe(baselineEntries)
        }

        acceptedVoid(await session.cancel(), 'state-only cancel')
        const observed = defined(await waitFor('Native status-only observation before journal delivery', () => views.at(-1),
          result => result?.kind === 'ok'
            && result.value.snapshot.running === false
            && result.value.snapshot.projections.state === 'current'
            && result.value.snapshot.projections.title === 'native observed title'), 'Native status-only observation')
        assert(observed.kind === 'ok')
        const statusOnlyCallbacks = views.length - viewsAtHold - projectionOnlyCallbacks
        expect(statusOnlyCallbacks).toBeGreaterThan(0)
        for (const result of views.slice(viewsAtHold)) {
          assert(result.kind === 'ok')
          expect(result.value.window.revision).toBe(initialRevision)
          expect(result.value.window.change).toEqual({ kind: 'state' })
          expect(result.value.window.entries).toBe(baselineEntries)
        }

        mux.releaseHeld()
        const afterJournal = defined(await waitFor('Native journal delta after held delivery', () => views.at(-1),
          result => result?.kind === 'ok' && result.value.window.revision > initialRevision), 'Native journal delta')
        assert(afterJournal.kind === 'ok')
        const deliveredDeltaSeqs = views.slice(viewsAtHold).flatMap(result => result.kind === 'ok'
          && result.value.window.change.kind === 'append'
          ? result.value.window.change.entries.filter(entry => entry.type === 'event').map(entry => entry.event.seq)
          : [])
        expect(deliveredDeltaSeqs.length,
          'the released real journal must reach the observer as observed append deltas').toBeGreaterThan(0)
        expect(new Set(deliveredDeltaSeqs).size).toBe(deliveredDeltaSeqs.length)
        writeFileSync(host.holdReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const cancelledEnd = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'turn/end', 'observed cancelled turn/end')
        const cancelledTurn = Number(nearestTurnStart(durableEvents(scene, sessionId), cancelledEnd).data?.turn)
        await waitForTurnEnd(scene, sessionId, cancelledTurn, 'observed cancelled turn')
        const durableSeqsAfterRelease = durableEvents(scene, sessionId)
          .filter(event => typeof event.seq === 'number').map(seqOf)
        for (const seq of deliveredDeltaSeqs) {
          expect(durableSeqsAfterRelease,
            'every observed append delta must be an actual durable Session event').toContain(seq)
        }

        const sibling = ok(await client.openSession(sessionId), 'independent observer sibling')
        let siblingCalls = 0
        let throwingCalls = 0
        const offSibling = sibling.subscribe(() => { siblingCalls += 1 })
        const offThrow = sibling.subscribe(() => {
          throwingCalls += 1
          throw new Error('listener failure must stay observer-local')
        })
        const siblingBeforeRename = siblingCalls
        committed(await session.rename('native sibling title'), 'sibling-observed rename')
        await waitFor('sibling survives another listener failure', () => siblingCalls, value => value > siblingBeforeRename)
        expect(throwingCalls).toBe(1)
        offThrow()

        // An explicit off must leave the released observer silent while the
        // still-live observer receives the next real rename.
        let offDemoCalls = 0
        const offDemo = sibling.subscribe(() => { offDemoCalls += 1 })
        const offDemoInitial = offDemoCalls
        expect(offDemoInitial).toBeGreaterThan(0)
        offDemo()
        const siblingBeforeOffRename = siblingCalls
        committed(await session.rename('native sibling after off title'), 'rename after explicit off')
        await waitFor('live sibling observes the post-off rename', () => siblingCalls, value => value > siblingBeforeOffRename)
        expect(offDemoCalls, 'an explicitly released observer must stay silent').toBe(offDemoInitial)

        let reentrantClose: Promise<void> | undefined
        let reentrantCalls = 0
        sibling.subscribe(() => {
          reentrantCalls += 1
          reentrantClose ??= sibling.close()
        })
        expect(reentrantCalls).toBe(1)
        assert(reentrantClose !== undefined)
        await reentrantClose
        expect(sibling.snapshot().kind).toBe('closed')
        offSibling()
        expect(session.snapshot().kind).toBe('ok')

        // A closed-handle subscription is a terminal admission: a throwing
        // immediate callback must stay observer-local and leave the live
        // sibling unaffected.
        let liveSiblingCalls = 0
        const offLiveSibling = session.subscribe(() => { liveSiblingCalls += 1 })
        const liveSiblingInitial = liveSiblingCalls
        expect(liveSiblingInitial).toBeGreaterThan(0)
        expect(() => {
          const inert = sibling.subscribe(() => { throw new Error('immediate closed callback must stay observer-local') })
          inert()
        }).not.toThrow()
        committed(await session.rename('native sibling after closed throw'), 'rename after throwing closed subscription')
        await waitFor('live sibling observes the post-closed-throw rename', () => liveSiblingCalls,
          value => value > liveSiblingInitial)
        offLiveSibling()
        expect(session.snapshot().kind).toBe('ok')

        const subagentViews: Array<NativeResultLike<NativeSubagentSnapshot>> = []
        const offSubagents = session.observeSubagents(result => { subagentViews.push(result) })
        const initialSubagents = defined(await waitFor('initial Native subagent observation', () => subagentViews.at(-1),
          result => result?.kind === 'ok'), 'initial Native subagent observation')
        assert(initialSubagents.kind === 'ok')

        await new Promise<void>(resolve => { queueMicrotask(resolve) })
        const viewsBeforeUnrelatedList = views.length
        const unrelated = await createSession(scene, client, 'unrelated-list')
        await waitFor('unrelated Session in public roster', () => client?.listSessions(),
          result => result?.kind === 'ok' && result.value.some(row => row.sessionId === unrelated.sessionId))
        await unrelated.session.close()
        await new Promise<void>(resolve => { queueMicrotask(resolve) })
        const unrelatedListCallbacks = views.length - viewsBeforeUnrelatedList
        expect(unrelatedListCallbacks, 'unrelated Session list changes must not publish the target observer').toBe(0)

        const beforeFailure = ok(await client.listSessions(), 'Session roster before injected read failure')
        const originalFetch = globalThis.fetch
        const listRequests: string[] = []
        let listFailureHit = false
        globalThis.fetch = async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, origin)
          if (typeof init?.body === 'string') {
            try {
              if (JSON.parse(init.body)?.method === 'session/list') listRequests.push(`${url.host}${url.pathname}`)
            } catch { /* not a JSON Remote request */ }
          }
          if (!listFailureHit && url.host === expectedHost && url.pathname === '/api/session/list' && typeof init?.body === 'string') {
            let method: unknown
            try { method = JSON.parse(init.body)?.method } catch { method = undefined }
            if (method === 'session/list') {
              listFailureHit = true
              const response = await originalFetch(input, init)
              await response.body?.cancel()
              throw new TypeError('qualification: one Session-list transport failure')
            }
          }
          return await originalFetch(input, init)
        }
        let failedList: NativeResultLike<readonly NativeSessionSummary[]> | undefined
        try {
          failedList = await client.listSessions()
        } finally {
          globalThis.fetch = originalFetch
        }
        expect(listFailureHit, `session/list control missed: ${JSON.stringify(listRequests)}`).toBe(true)
        expect(failedList?.kind, `failed list must not publish cache success: ${resultSummary(failedList!)}`).not.toBe('ok')
        expect(failedList?.kind).not.toBe('accepted')
        const recoveredRoster = ok(await client.listSessions(), 'Session roster after injected read failure')
        expect(recoveredRoster).toEqual(beforeFailure)
        expect(recoveredRoster.find(row => row.sessionId === sessionId)?.title).toBe('native sibling after closed throw')

        let responseArrived = false
        let responseReleased = false
        let releaseResponse!: () => void
        const heldResponse = new Promise<void>(resolve => {
          releaseResponse = () => {
            responseReleased = true
            resolve()
          }
        })
        let currentRosterCount = 0
        let pendingList: Promise<NativeResultLike<readonly NativeSessionSummary[]>> | undefined
        let heldListHit = false
        let resolverPageCalls = 0
        let holdResolverPages = false
        let secondResolverPageArrived = false
        const resolverPageGate = Promise.withResolvers<void>()
        let staleResolverPageCalls = 0
        let staleResolutionKind: string | undefined
        let replacementResolution: NativePromptResolution | undefined
        globalThis.fetch = async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, origin)
          if (!heldListHit && url.host === expectedHost && url.pathname === '/api/session/list' && typeof init?.body === 'string') {
            let method: unknown
            try { method = JSON.parse(init.body)?.method } catch { method = undefined }
            if (method === 'session/list') {
              heldListHit = true
              const response = await originalFetch(input, init)
              responseArrived = true
              if (!responseReleased) {
                const signal = init.signal ?? undefined
                let onAbort: (() => void) | undefined
                try {
                  await new Promise<void>((resolve, reject) => {
                    onAbort = () => reject(signal?.reason)
                    signal?.addEventListener('abort', onAbort, { once: true })
                    if (signal?.aborted) onAbort()
                    void heldResponse.then(resolve)
                  })
                } finally {
                  if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
                }
              }
              return response
            }
          }
          if (holdResolverPages && methodOf(init) === 'session/page') {
            resolverPageCalls += 1
            const response = await originalFetch(input, init)
            if (resolverPageCalls === 2) {
              secondResolverPageArrived = true
              await resolverPageGate.promise
            }
            return response
          }
          return await originalFetch(input, init)
        }
        const viewBoundary = views.length
        const subagentBoundary = subagentViews.length
        try {
          const beforeDrop = ok(client.status(), 'status before list generation drop')
        expect(beforeDrop.sessionAccess).toBe('current')
          pendingList = client.listSessions()
          await waitFor('held Session-list response reached the control barrier', () => responseArrived,
            value => value, 20_000)
          const oldFollow = defined(await waitFor('exact Session follow opening before list generation drop', () => mux?.rows().find(row =>
            row.value.type === 'snapshot' && row.value.header?.id === sessionId
            && mux!.opens().some(open => open.socket === row.socket && open.streamId === row.streamId && open.endpoint === 'session/follow')),
          row => row !== undefined), 'exact Session follow opening before list generation drop')
          // One root fixed-cut scan against the persisted cold target reaches
          // its second real page before the physical carrier loss.
          holdResolverPages = true
          const pendingResolution = client.resolvePrompt(cold.sessionId, cold.promptRequestId, { maxMessages: 1, pageLimit: 100 })
          await waitFor('held second cold resolver page', () => secondResolverPageArrived, value => value, 20_000)
          const oldSocket = defined(mux.terminate(oldFollow.socket), 'exact Native mux socket for list generation drop')
          expect(oldSocket).toBe(oldFollow.socket)
          const expiredAccess = defined(await waitFor('expired session access after the exact carrier loss', () => client?.status(),
            result => result?.kind === 'ok' && result.value.sessionAccess === 'expired'), 'expired session access after carrier loss')
          assert(expiredAccess.kind === 'ok')
          await waitFor('replacement public Connection generation', () => client?.status(),
            result => result?.kind === 'ok' && result.value.transport === 'connected'
              && result.value.generationId !== beforeDrop.generationId)
          const replacementStatus = ok(client!.status(), 'status on the replacement generation')
          expect(replacementStatus.transport).toBe('connected')
          expect(replacementStatus.sessionAccess).toBe('expired')
          expect(replacementStatus.generationId).not.toBe(beforeDrop.generationId)
          resolverPageGate.resolve()
          const staleResolution = await settleWithin(pendingResolution, 'held cold resolver settlement after generation replacement', 30_000)
          holdResolverPages = false
          staleResolverPageCalls = resolverPageCalls
          staleResolutionKind = staleResolution.kind
          expect(staleResolution.kind, `old root resolver must be stale: ${resultSummary(staleResolution)}`).toBe('stale')
          expect(staleResolverPageCalls, 'the superseded fixed cut must not request another page').toBe(2)
          releaseResponse?.()
          const late = await pendingList
          expect(late.kind, `late list result must be stale: ${resultSummary(late)}`).toBe('stale')
          const currentRoster = ok(await client.listSessions(), 'Session roster on replacement generation')
          currentRosterCount = currentRoster.length
          expect(currentRoster.map(row => row.sessionId)).toEqual(beforeFailure.map(row => row.sessionId))
          expect(oldSocket.readyState).not.toBe(1)
          replacementResolution = resolved(await client.resolvePrompt(cold.sessionId, cold.promptRequestId, {
            maxMessages: 1,
            pageLimit: 100,
          }), 'replacement-generation cold root resolution')
          expect(replacementResolution).toMatchObject({
            source: 'user-message',
            requestId: cold.promptRequestId,
            messageId: cold.promptMessageId,
            turn: cold.promptTurn,
          })
        } finally {
          holdResolverPages = false
          resolverPageGate.resolve()
          globalThis.fetch = originalFetch
          releaseResponse()
          try {
            if (!responseArrived && client !== undefined) {
              await client.close()
              client = undefined
            }
          } finally {
            await pendingList?.catch(() => undefined)
          }
        }
        const staleView = defined(await waitFor('Session observer terminal stale after list generation drop', () => views.at(-1),
          result => result?.kind === 'stale'), 'Session observer terminal stale')
        expect(staleView.kind).toBe('stale')
        const staleSubagents = defined(await waitFor('Subagent observer terminal stale after list generation drop', () => subagentViews.at(-1),
          result => result?.kind === 'stale'), 'Subagent observer terminal stale')
        expect(staleSubagents.kind).toBe('stale')
        const staleViewsAfterLoss = views.slice(viewBoundary)
        const staleSubagentsAfterLoss = subagentViews.slice(subagentBoundary)
        expect(staleViewsAfterLoss, 'old Session observer must emit exactly one stale and no replacement ok').toEqual([
          expect.objectContaining({ kind: 'stale', code: 'NATIVE_GENERATION_STALE' }),
        ])
        expect(staleSubagentsAfterLoss, 'old Subagent observer must emit exactly one stale and no replacement ok').toEqual([
          expect.objectContaining({ kind: 'stale', code: 'NATIVE_GENERATION_STALE' }),
        ])
        const staleViewCount = staleViewsAfterLoss.length
        const staleSubagentCount = staleSubagentsAfterLoss.length
        const dispatched: string[] = []
        const staleFetch = globalThis.fetch
        globalThis.fetch = async (input, init) => {
          if (typeof init?.body === 'string') {
            try {
              const method = JSON.parse(init.body)?.method
              if (typeof method === 'string') dispatched.push(method)
            } catch { /* not a JSON Remote request */ }
          }
          return await staleFetch(input, init)
        }
        try {
          expect(session.snapshot().kind, 'old aggregate snapshot must be stale').toBe('stale')
          expect((await session.prompt({ content: [{ type: 'text', text: 'native stale prompt must not dispatch' }] })).kind,
            'old aggregate prompt must be stale').toBe('stale')
          expect((await session.cancel()).kind, 'old aggregate cancel must be stale').toBe('stale')
          expect((await session.history({ maxMessages: 20 })).kind, 'old aggregate history must be stale').toBe('stale')
          const immediateViews: Array<NativeResultLike<NativeSessionView>> = []
          const offImmediateViews = session.subscribe(result => { immediateViews.push(result) })
          const immediateSubagents: Array<NativeResultLike<NativeSubagentSnapshot>> = []
          const offImmediateSubagents = session.observeSubagents(result => { immediateSubagents.push(result) })
          expect(immediateViews).toEqual([expect.objectContaining({ kind: 'stale', code: 'NATIVE_GENERATION_STALE' })])
          expect(immediateSubagents).toEqual([expect.objectContaining({ kind: 'stale', code: 'NATIVE_GENERATION_STALE' })])
          offImmediateViews()
          offImmediateSubagents()
          const followOpensBeforeStaleOpen = mux!.opens().filter(open => open.endpoint === 'session/follow').length
          expect((await client!.openSession(sessionId)).kind, 'same stale root must not retain/open the Session again').toBe('stale')
          expect(mux!.opens().filter(open => open.endpoint === 'session/follow').length,
            'stale openSession must not create another follow stream').toBe(followOpensBeforeStaleOpen)
        } finally {
          globalThis.fetch = staleFetch
        }
        await new Promise<void>(resolve => { queueMicrotask(resolve) })
        expect(views.slice(viewBoundary)).toHaveLength(staleViewCount)
        expect(subagentViews.slice(subagentBoundary)).toHaveLength(staleSubagentCount)
        expect(dispatched.some(method => ['session/prompt', 'session/cancel', 'session/page', 'session/projections'].includes(method)),
          `stale aggregate dispatched new work: ${JSON.stringify(dispatched)}`).toBe(false)
        // The retired owned configuration entry has no stale arm to assert:
        // the old aggregate stays terminal while a root configuration read on
        // the replacement generation is independently current.
        expect(ok(await client!.readConfiguration(sessionId), 'replacement-generation root configuration').title)
          .toBe('native sibling after closed throw')
        offSubagents()
        const hostAfterDrop = await scene.hostStatus(host)
        expect(hostAfterDrop.localHost.instanceId).toBe(host.ready.localHost.instanceId)
        expect(hostAfterDrop.localHost.hostPid).toBe(host.ready.localHost.hostPid)
        if (process.platform === 'darwin') {
          const initialBirth = defined(host.ready.localHost.hostKernelIdentity, 'initial Host kernel birth')
          const afterBirth = defined(hostAfterDrop.localHost.hostKernelIdentity, 'replacement-checked Host kernel birth')
          expect(afterBirth).toEqual(initialBirth)
        } else {
          const initialBirth = defined(host.ready.localHost.hostStarttime, 'initial Host starttime')
          const afterBirth = defined(hostAfterDrop.localHost.hostStarttime, 'replacement-checked Host starttime')
          expect(afterBirth).toBe(initialBirth)
        }
        const workspaceClient = defined(client, 'Native Client for Workspace discovery')
        const workspaceMux = defined(mux, 'Native mux control for Workspace discovery')
        const beforeWorkspaceDrop = ok(await workspaceClient.listWorkspaces(), 'Workspace baseline before held interruption')
        const observedWorkspace = defined(beforeWorkspaceDrop.items.find(row => row.workspaceId === observationWorkspaceId), 'observed Workspace in official baseline')
        expect(observedWorkspace.sessionIds).toContain(sessionId)
        const beforeWorkspaceGeneration = ok(workspaceClient.status(), 'status before held Workspace baseline')
        const workspaceOpensBeforeHold = workspaceMux.opens().filter(open => open.endpoint === 'workspace/follow').length
        workspaceMux.arm('workspace/follow')
        let heldWorkspaceSettled: NativeResultLike<NativeWorkspaceRoster> | undefined
        const pendingWorkspaces = workspaceClient.listWorkspaces().then(result => {
          heldWorkspaceSettled = result
          return result
        })
        try {
          await waitFor('held Workspace baseline reached the control barrier', () => workspaceMux.heldCount(),
            count => count > 0, 20_000)
          const heldWorkspace = defined(workspaceMux.heldRecords().at(-1), 'held one-shot Workspace baseline frame')
          expect(heldWorkspace.endpoint).toBe('workspace/follow')
          expect(heldWorkspace.value.type).toBe('baseline')
          expect(Array.isArray(heldWorkspace.value.value?.items)).toBe(true)
          const heldWorkspaceOpen = defined(workspaceMux.opens().find(open => open.streamId === heldWorkspace.streamId
            && open.socket === heldWorkspace.socket && open.endpoint === heldWorkspace.endpoint), 'held Workspace stream identity')
          expect(workspaceMux.opens().filter(open => open.endpoint === 'workspace/follow').length).toBe(workspaceOpensBeforeHold + 1)
          expect(heldWorkspaceSettled, 'held read must not publish an early success').toBeUndefined()
          const oldWorkspaceSocket = defined(workspaceMux.terminate(heldWorkspace.socket), 'exact held Native mux socket for Workspace generation drop')
          expect(oldWorkspaceSocket).toBe(heldWorkspace.socket)
          await waitFor('old Workspace read settled after exact carrier loss', () => heldWorkspaceSettled,
            result => result !== undefined, 20_000)
          const lateBeforeRelease = defined(heldWorkspaceSettled, 'old Workspace read settlement before held delivery')
          expect(lateBeforeRelease.kind, `old Workspace read must fail before held delivery: ${resultSummary(lateBeforeRelease)}`).not.toBe('ok')
          expect(['stale', 'unavailable']).toContain(lateBeforeRelease.kind)
          await waitFor('replacement public generation after held Workspace baseline', () => workspaceClient.status(),
            result => result?.kind === 'ok' && result.value.transport === 'connected'
              && result.value.generationId !== beforeWorkspaceGeneration.generationId)
          workspaceMux.releaseHeld()
          const lateWorkspaces = await settleWithin(pendingWorkspaces, 'late Workspace read settlement', 30_000)
          expect(lateWorkspaces.kind, `late Workspace baseline must not be old success: ${resultSummary(lateWorkspaces)}`).not.toBe('ok')
          expect(['stale', 'unavailable']).toContain(lateWorkspaces.kind)
          expect(workspaceMux.opens().filter(open => open.endpoint === 'workspace/follow').length).toBe(workspaceOpensBeforeHold + 1)
          const freshWorkspaces = ok(await workspaceClient.listWorkspaces(), 'Workspace baseline on replacement generation')
          const replacementGenerationId = ok(workspaceClient.status(), 'status on replacement generation').generationId
          const freshObserved = defined(freshWorkspaces.items.find(row => row.workspaceId === observationWorkspaceId), 'observed Workspace after generation drop')
          expect(freshObserved.sessionIds).toContain(sessionId)
          expect(freshObserved.path).toBe(observedWorkspace.path)
          expect(oldWorkspaceSocket.readyState).not.toBe(1)
          const workspaceOpen = defined(workspaceMux.opens().filter(open => open.endpoint === 'workspace/follow').at(-1), 'official workspace/follow stream open')
          expect(workspaceOpen.streamId).not.toBe(heldWorkspaceOpen.streamId)
          expect(workspaceMux.opens().filter(open => open.endpoint === 'workspace/follow').length).toBe(workspaceOpensBeforeHold + 2)
          const workspaceCancelled = workspaceMux.cancels().some(cancel => cancel.socket === workspaceOpen.socket
            && cancel.streamId === workspaceOpen.streamId && cancel.endpoint === workspaceOpen.endpoint)
          expect(workspaceCancelled, 'fresh Workspace read must send cancel on the same socket and stream').toBe(true)
          const hostAfterWorkspaceDrop = await scene.hostStatus(host)
          expect(hostAfterWorkspaceDrop.localHost.instanceId).toBe(host.ready.localHost.instanceId)
          expect(hostAfterWorkspaceDrop.localHost.hostPid).toBe(host.ready.localHost.hostPid)
          if (process.platform === 'darwin') {
            const initialBirth = defined(host.ready.localHost.hostKernelIdentity, 'initial Host kernel birth before Workspace loss')
            const afterBirth = defined(hostAfterWorkspaceDrop.localHost.hostKernelIdentity, 'Host kernel birth after Workspace loss')
            expect(afterBirth).toEqual(initialBirth)
          } else {
            expect(hostAfterWorkspaceDrop.localHost.hostStarttime).toBe(host.ready.localHost.hostStarttime)
          }

          const workspaceOpensBeforeCloseHold = workspaceMux.opens().filter(open => open.endpoint === 'workspace/follow').length
          workspaceMux.arm('workspace/follow')
          let closedRead: NativeResultLike<NativeWorkspaceRoster> | undefined
          let closeWorkspaceSettled: NativeResultLike<NativeWorkspaceRoster> | undefined
          const pendingCloseRead = workspaceClient.listWorkspaces().then(result => {
            closeWorkspaceSettled = result
            return result
          })
          try {
            await waitFor('held Workspace baseline before Native close', () => workspaceMux.heldCount(),
              count => count > 0, 20_000)
            const closeHeldWorkspace = defined(workspaceMux.heldRecords().at(-1), 'held one-shot Workspace baseline before close')
            expect(closeHeldWorkspace.endpoint).toBe('workspace/follow')
            expect(closeHeldWorkspace.value.type).toBe('baseline')
            expect(Array.isArray(closeHeldWorkspace.value.value?.items)).toBe(true)
            expect(workspaceMux.opens().filter(open => open.endpoint === 'workspace/follow').length).toBe(workspaceOpensBeforeCloseHold + 1)
            expect(closeWorkspaceSettled).toBeUndefined()
            const closing = workspaceClient.close()
            closedRead = await settleWithin(pendingCloseRead, 'pending Workspace read close settlement', 30_000)
            await settleWithin(closing, 'Native Client close settlement', 30_000)
            client = undefined
            expect(closedRead.kind, `pending Workspace read must settle closed: ${resultSummary(closedRead)}`).toBe('closed')
            expect(workspaceMux.opens().filter(open => open.endpoint === 'workspace/follow').length).toBe(workspaceOpensBeforeCloseHold + 1)
          } finally {
            try {
              if (client !== undefined) await settleWithin(client.close(), 'emergency Native Client close', 30_000)
            } finally {
              client = undefined
              workspaceMux.releaseHeld()
              await settleWithin(pendingCloseRead.catch(() => undefined), 'pending Workspace read drain', 30_000)
            }
          }
          const hostAfterWorkspaceClose = await scene.hostStatus(host)
          expect(hostAfterWorkspaceClose.localHost.instanceId).toBe(host.ready.localHost.instanceId)
          expect(hostAfterWorkspaceClose.localHost.hostPid).toBe(host.ready.localHost.hostPid)
          if (process.platform === 'darwin') {
            const initialBirth = defined(host.ready.localHost.hostKernelIdentity, 'initial Host kernel birth before Workspace close')
            const afterBirth = defined(hostAfterWorkspaceClose.localHost.hostKernelIdentity, 'Host kernel birth after Workspace close')
            expect(afterBirth).toEqual(initialBirth)
          } else {
            expect(hostAfterWorkspaceClose.localHost.hostStarttime).toBe(host.ready.localHost.hostStarttime)
          }
          off()
          pass('workspace-discovery-loss-and-close', {
            observedWorkspaceId: observationWorkspaceId,
            observedMemberCount: freshObserved.sessionIds.length,
            lateReadKind: lateWorkspaces.kind,
            lateReadSettledBeforeHeldDelivery: true,
            replacementGenerationId,
            heldWorkspaceStreamId: heldWorkspaceOpen.streamId,
            heldWorkspaceSocket: oldWorkspaceSocket === heldWorkspace.socket,
            workspaceOpenStreamId: workspaceOpen.streamId,
            workspaceCancelled,
            hostAfterLoss: {
              instanceId: hostAfterWorkspaceDrop.localHost.instanceId,
              hostPid: hostAfterWorkspaceDrop.localHost.hostPid,
              sameHostBirth: true,
            },
            closeReadKind: closedRead.kind,
            hostAfterClose: {
              instanceId: hostAfterWorkspaceClose.localHost.instanceId,
              hostPid: hostAfterWorkspaceClose.localHost.hostPid,
              sameHostBirth: true,
            },
          })
        } finally {
          try {
            if (client !== undefined) await settleWithin(client.close(), 'emergency Workspace discovery Client close', 30_000)
          } finally {
            client = undefined
            workspaceMux.releaseHeld()
            await settleWithin(pendingWorkspaces.catch(() => undefined), 'Workspace discovery drain', 30_000)
          }
        }
        pass('state-only-and-list-currentness', {
          sessionId,
          initialRevision,
          observedRevision: observed.value.window.revision,
          observedChange: observed.value.window.change,
          projectionOnlyCallbacks,
          statusOnlyCallbacks,
          unrelatedListCallbacks,
          staleViewCount,
          staleSubagentCount,
          staleDispatches: dispatched,
          rootResolutionMidScan: { kind: staleResolutionKind, pageCalls: staleResolverPageCalls },
          rootResolutionReplacement: replacementResolution?.source,
          listFailureHit,
          heldListHit,
          recoveredRosterCount: recoveredRoster.length,
          currentRosterCount,
          hostAfterDrop: { instanceId: hostAfterDrop.localHost.instanceId, hostPid: hostAfterDrop.localHost.hostPid, sameHostBirth: true },
        })
      } finally {
        try {
          await client?.close()
        } finally {
          try {
            mux?.releaseHeld()
            mux?.dispose()
          } finally {
            await scene.stopHost(host)
          }
        }
      }
    }

    // Typed file bytes use official staging and reach durable/model consumers.
    {
      const host = await scene.startHost({ scenario: 'foreground-tool', holdTool: true })
      let client: NativeClient | undefined
      const hostOrigin = host.ready.localHost.origin
      assert(typeof hostOrigin === 'string' && hostOrigin !== '')
      const originalFetch = globalThis.fetch
      let uploadCalls = 0
      let promptCalls = 0
      let uploadsBeforePrompt = -1
      let callbackCountBeforePrompt = -1
      const callbackIds: string[] = []
      let uploadsAtCallback = -1
      globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, hostOrigin)
        if (url.pathname === '/api/session/uploadFileBinary') uploadCalls += 1
        if (methodOf(init) === 'session/prompt') {
          promptCalls += 1
          uploadsBeforePrompt = uploadCalls
          callbackCountBeforePrompt = callbackIds.length
        }
        return await originalFetch(input, init)
      }
      try {
        client = await attach(scene, host)
        const { sessionId, session } = await createSession(scene, client, 'file-input')
        const bytes = Buffer.from('native typed file payload\n', 'utf8')
        const prompt = accepted(await session.prompt({
          content: [
            { type: 'text', text: 'native typed file input' },
            { type: 'file', name: 'native-input.txt', bytes },
          ],
          onRequestId: requestId => {
            callbackIds.push(requestId)
            uploadsAtCallback = uploadCalls
          },
        }), 'typed file prompt')
        expect(callbackIds, 'the staging callback observes exactly the official request id').toEqual([prompt.requestId])
        expect(uploadsAtCallback, 'the real upload must already have happened when the callback runs').toBeGreaterThanOrEqual(1)
        expect(uploadsBeforePrompt, 'the business prompt must follow the real staged upload').toBeGreaterThanOrEqual(1)
        expect(callbackCountBeforePrompt, 'the callback must run before the business prompt is dispatched').toBe(1)
        const user = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'user/message' && event.data?.source?.rpcId === prompt.requestId,
          'typed file durable user/message')
        const file = (user.data?.content ?? []).find((part: Record<string, any>) => part.type === 'file')?.attachment
        expect(file).toBeDefined()
        expect(file.name).toBe('native-input.txt')
        expect(file.bytes).toBe(bytes.byteLength)
        const promptEvidencePath = scene.installation.base.env.SPLIT_PROCESS_PROMPT_EVIDENCE
        const modelRow = await waitFor('model request userFiles', () => {
          if (!existsSync(promptEvidencePath)) return undefined
          const text = readFileSync(promptEvidencePath, 'utf8')
          if (!text.endsWith('\n')) return undefined
          return text.slice(0, -1).split('\n').filter(Boolean).map(line => JSON.parse(line))
            .find(row => row.userFileHandles?.some((text: string) => text.includes(file.name)
              && text.includes(`${bytes.byteLength} bytes`)))
        }, value => value !== undefined)
        expect(modelRow.userFileHandles.some((text: string) => text.includes(file.attachmentId.slice(0, 15))
          && text.includes(file.name) && text.includes(`${bytes.byteLength} bytes`))).toBe(true)
        const toolCall = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'c1_foreground_tool',
          'typed file tool/call')
        writeFileSync(host.toolReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const terminal = await waitForPromptTerminal(scene, sessionId, prompt.requestId, 'typed file prompt')
        const toolResult = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === toolCall.data?.callId,
          'typed file tool/result')
        expect(toolResult.data?.message?.isError).not.toBe(true)

        // The staging/business boundary is one real upload: after the receipt
        // exists, the callback aborts, and no business prompt may be sent.
        const abort = new AbortController()
        const abortIds: string[] = []
        const uploadsBeforeAbort = uploadCalls
        const promptsBeforeAbort = promptCalls
        const abortBytes = Buffer.from('native abort staging payload\n', 'utf8')
        const aborted = await session.prompt({
          content: [
            { type: 'text', text: 'native typed file abort after staging' },
            { type: 'file', name: 'native-abort.txt', bytes: abortBytes },
          ],
          signal: abort.signal,
          onRequestId: requestId => {
            abortIds.push(requestId)
            abort.abort(new Error('qualification: abort after the staged receipt'))
          },
        })
        expect(aborted.kind, `staging-complete abort must stay pre-dispatch: ${resultSummary(aborted)}`).toBe('not-dispatched')
        expect(aborted).toMatchObject({ code: 'NATIVE_OPERATION_CANCELLED', requestId: abortIds[0] })
        expect(abortIds).toHaveLength(1)
        expect(typeof abortIds[0]).toBe('string')
        expect(uploadCalls - uploadsBeforeAbort, 'the aborted prompt still staged its file exactly once').toBe(1)
        expect(promptCalls - promptsBeforeAbort, 'an aborted staged prompt must dispatch no business prompt').toBe(0)
        pass('typed-file-input', {
          sessionId,
          attachment: file,
          modelRow,
          terminal,
          toolCallId: toolCall.data?.callId,
          callback: { count: callbackIds.length, idMatched: callbackIds[0] === prompt.requestId, uploadsBeforePrompt },
          stagingAbort: { result: aborted.kind, code: aborted.kind === 'not-dispatched' ? aborted.code : undefined, uploads: 1, dispatches: 0 },
        })
      } finally {
        globalThis.fetch = originalFetch
        await client?.close()
        await scene.stopHost(host)
      }
    }

    // A real user skill is resolved by the Host tool and replayed durably.
    {
      const skillDir = join(scene.installation.dshHome, 'skills', 'native-skill')
      mkdirSync(skillDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(skillDir, 'SKILL.md'), [
        '---',
        'name: native-skill',
        'description: Native candidate skill',
        '---',
        '',
        'NATIVE_SKILL_INSTRUCTIONS_MARKER',
        '',
      ].join('\n'), { mode: 0o600 })
      const host = await scene.startHost({ scenario: 'native-skill' })
      let client: NativeClient | undefined
      try {
        client = await attach(scene, host)
        const { sessionId, session } = await createSession(scene, client, 'skill')
        const skillCatalog = ok(await session.skills(), 'human skill catalog')
        const nativeSkill = defined(skillCatalog.find(skill => skill.name === 'native-skill'), 'public native-skill descriptor')
        expect(nativeSkill.description).toBe('Native candidate skill')
        expect(nativeSkill).not.toHaveProperty('path')
        expect(nativeSkill.modelInvocable).toBeTypeOf('boolean')
        const prompt = accepted(await session.prompt({ content: [{ type: 'text', text: 'native user skill' }] }), 'skill prompt')
        const call = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'skill',
          'user skill tool/call')
        expect(call.data?.arguments).toContain('native-skill')
        const result = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data?.callId,
          'user skill tool/result')
        expect(result.data?.message?.isError).not.toBe(true)
        expect(eventText(result)).toContain('NATIVE_SKILL_INSTRUCTIONS_MARKER')
        const terminal = await waitForPromptTerminal(scene, sessionId, prompt.requestId, 'skill prompt')
        pass('user-skill', { sessionId, toolCallId: call.data?.callId, terminal, skill: nativeSkill })
        await session.close()
        const afterClose = await session.skills()
        expect(afterClose.kind, resultSummary(afterClose)).toBe('closed')
      } finally {
        await client?.close()
        await scene.stopHost(host)
      }
    }

    // Canonical command identity and narrow readback failures keep truthful result categories.
    {
      const host = await scene.startHost({ scenario: 'foreground-tool' })
      let client: NativeClient | undefined
      const originalFetch = globalThis.fetch
      const withFetch = async <T>(handler: typeof fetch, operation: () => Promise<T>): Promise<T> => {
        globalThis.fetch = handler
        try { return await operation() } finally { globalThis.fetch = originalFetch }
      }
      try {
        client = await attach(scene, host)
        const { sessionId, session } = await createSession(scene, client, 'config-negative')
        const eventCut = (scene.sessionEvents(sessionId) ?? []).length

        let executions = 0
        let permissionHandlerCommandId: string | undefined
        const permissionHandler = await withFetch(async (input, init) => {
          if (methodOf(init) === 'commands/execute') {
            executions += 1
            return await rewriteRemoteResponse(await originalFetch(input, init), payload => {
              permissionHandlerCommandId = payload.result?.value?.commandId
              assert(typeof permissionHandlerCommandId === 'string' && permissionHandlerCommandId !== '')
              payload.result.value.result = { kind: 'error', text: 'canonical permission refusal' }
            })
          }
          return await originalFetch(input, init)
        }, async () => session.selectPermissionPreset('read-only'))
        expect(permissionHandler).toMatchObject({ kind: 'unknown', code: 'NATIVE_PERMISSION_COMMAND_OUTCOME_UNKNOWN' })
        assert(permissionHandler.kind === 'unknown')
        assert(typeof permissionHandler.commandId === 'string' && permissionHandler.commandId !== '')
        expect(permissionHandler.commandId).toBe(permissionHandlerCommandId)
        expect(executions).toBe(1)
        await scene.waitForSessionEvent(sessionId, eventCut,
          event => event.type === 'permission/preset' && event.data?.preset === 'read-only',
          'permission effect before error result')

        executions = 0
        await withFetch(async (input, init) => {
          if (methodOf(init) === 'commands/list') {
            return await rewriteRemoteResponse(await originalFetch(input, init), payload => {
              for (const command of payload.result.value as Array<Record<string, unknown>>) {
                if (command.name === 'permission') command.definitionId = 'test/noncanonical-permission'
              }
            })
          }
          if (methodOf(init) === 'commands/execute') executions += 1
          return await originalFetch(input, init)
        }, async () => {
          expect(await session.selectPermissionPreset('read-only')).toMatchObject({ kind: 'unsupported', code: 'NATIVE_PERMISSION_COMMAND_UNSUPPORTED' })
        })
        expect(executions, 'a noncanonical permission command must not dispatch').toBe(0)

        executions = 0
        let planHandlerCommandId: string | undefined
        const planHandler = await withFetch(async (input, init) => {
          if (methodOf(init) === 'commands/execute') {
            executions += 1
            return await rewriteRemoteResponse(await originalFetch(input, init), payload => {
              planHandlerCommandId = payload.result?.value?.commandId
              assert(typeof planHandlerCommandId === 'string' && planHandlerCommandId !== '')
              payload.result.value.result = { kind: 'error', text: 'canonical plan refusal' }
            })
          }
          return await originalFetch(input, init)
        }, async () => session.selectPlanMode(true))
        expect(planHandler).toMatchObject({ kind: 'unknown', code: 'NATIVE_PLAN_COMMAND_OUTCOME_UNKNOWN' })
        assert(planHandler.kind === 'unknown')
        assert(typeof planHandler.commandId === 'string' && planHandler.commandId !== '')
        expect(planHandler.commandId).toBe(planHandlerCommandId)
        expect(executions).toBe(1)
        await scene.waitForSessionEvent(sessionId, eventCut,
          event => event.type === 'plan/mode' && event.data?.active === true,
          'Plan effect before error result')

        executions = 0
        await withFetch(async (input, init) => {
          if (methodOf(init) === 'commands/list') {
            return await rewriteRemoteResponse(await originalFetch(input, init), payload => {
              for (const command of payload.result.value as Array<Record<string, unknown>>) {
                if (command.name === 'plan') command.definitionId = 'test/noncanonical-plan'
              }
            })
          }
          if (methodOf(init) === 'commands/execute') executions += 1
          return await originalFetch(input, init)
        }, async () => {
          expect(await session.selectPlanMode(true)).toMatchObject({ kind: 'unsupported', code: 'NATIVE_PLAN_COMMAND_UNSUPPORTED' })
        })
        expect(executions, 'a noncanonical plan command must not dispatch').toBe(0)

        executions = 0
        let projectionReads = 0
        let postDispatch: NativeResultLike<NativePermissionSelection> | undefined
        await withFetch(async (input, init) => {
          const method = methodOf(init)
          if (method === 'commands/execute') {
            executions += 1
            return await rewriteRemoteResponse(await originalFetch(input, init), payload => {
              payload.result.ok = false
              payload.result.error = { code: 'session/agent-busy', message: 'post-dispatch domain failure', details: { reason: 'competing writer' } }
              delete payload.result.value
            })
          }
          if (method === 'session/projections') projectionReads += 1
          return await originalFetch(input, init)
        }, async () => {
          postDispatch = await session.selectPermissionPreset('workspace-write')
          expect(postDispatch).toMatchObject({ kind: 'unknown', code: 'session/agent-busy' })
        })
        const postDispatchResult = defined(postDispatch, 'post-dispatch permission result')
        assert(postDispatchResult.kind === 'unknown')
        expect(postDispatchResult.commandId, 'an unproven command must not fabricate a command id').toBeUndefined()
        expect(executions, 'the post-dispatch wire error must not be replayed').toBe(1)
        expect(projectionReads, 'a command error must not be laundered through readback').toBe(0)
        await scene.waitForSessionEvent(sessionId, eventCut,
          event => event.type === 'permission/preset' && event.data?.preset === 'workspace-write',
          'effect before post-dispatch wire error')

        const readbackCase = async (
          rewrite: (payload: any) => void,
          operation: () => Promise<NativeResultLike<unknown>>,
          expected: Record<string, unknown>,
        ): Promise<string> => {
          let caseExecutions = 0
          let rewritten = false
          let commandId: string | undefined
          await withFetch(async (input, init) => {
            const method = methodOf(init)
            if (method === 'commands/execute') {
              caseExecutions += 1
              return await rewriteRemoteResponse(await originalFetch(input, init), payload => {
                commandId = payload.result?.value?.commandId
                assert(typeof commandId === 'string' && commandId !== '')
              })
            }
            if (!rewritten && method === 'session/projections') {
              rewritten = true
              return await rewriteRemoteResponse(await originalFetch(input, init), rewrite)
            }
            return await originalFetch(input, init)
          }, async () => {
            const result = await operation()
            expect(result).toMatchObject(expected)
            assert(result.kind === 'unknown')
            assert(typeof commandId === 'string' && commandId !== '')
            expect(result.commandId, 'the readback unknown must retain the actual settled command id').toBe(commandId)
          })
          expect(caseExecutions, 'a readback failure must not cause a second business write').toBe(1)
          expect(rewritten).toBe(true)
          assert(typeof commandId === 'string' && commandId !== '')
          return commandId
        }

        const permissionReadbackCommandId = await readbackCase(payload => { delete payload.result.value.values.permissions },
          () => session.selectPermissionPreset('read-only'),
          { kind: 'unknown', code: 'NATIVE_CONFIG_READBACK_MISSING' })
        const planReadbackCommandId = await readbackCase(payload => { delete payload.result.value.values.plan },
          () => session.selectPlanMode(false),
          { kind: 'unknown', code: 'NATIVE_CONFIG_READBACK_MISSING' })

        // A generic command's ordinary domain error does not prove the
        // handler never ran: it settles unknown, never rejected.
        executions = 0
        let genericDispatchMarker: string | undefined
        let genericFailureCode: string | undefined
        let malformedExecutionCode: string | undefined
        await withFetch(async (input, init) => {
          if (methodOf(init) === 'commands/execute') {
            executions += 1
            const envelope = typeof init?.body === 'string' ? JSON.parse(init.body) as { payload?: { args?: { line?: unknown } } } : undefined
            genericDispatchMarker = typeof envelope?.payload?.args?.line === 'string' ? envelope.payload.args.line : undefined
            return await rewriteRemoteResponse(await originalFetch(input, init), payload => {
              assert(payload.result?.ok === true)
              payload.result.ok = false
              payload.result.error = { code: 'session/model-unavailable', message: 'controlled generic command domain error' }
              delete payload.result.value
            })
          }
          return await originalFetch(input, init)
        }, async () => {
          const generic = await session.command({ line: '/plan off' })
          expect(generic.kind, resultSummary(generic)).toBe('unknown')
          assert(generic.kind === 'unknown')
          // A controlled response rewrite may be rejected by the strict
          // client codec before the SDK sees the domain code; either way the
          // outcome must stay unknown, never rejected or a fabricated success.
          expect(typeof generic.code).toBe('string')
          expect(generic.code.length).toBeGreaterThan(0)
          expect('commandId' in generic ? generic.commandId : undefined,
            'an unproven generic command fabricates no command id').toBeUndefined()
          genericFailureCode = generic.code
        })
        expect(executions, 'the generic command wire error must not be replayed').toBe(1)
        expect(genericDispatchMarker).toBe('/plan off')

        // A returned execution missing its non-empty id is unknown, not a
        // completed command and never a fabricated id.
        executions = 0
        await withFetch(async (input, init) => {
          if (methodOf(init) === 'commands/execute') {
            executions += 1
            return await rewriteRemoteResponse(await originalFetch(input, init), payload => {
              assert(payload.result?.ok === true)
              payload.result.value = { commandId: '', result: { kind: 'success' } }
            })
          }
          return await originalFetch(input, init)
        }, async () => {
          const malformed = await session.command({ line: '/plan' })
          expect(malformed.kind, resultSummary(malformed)).toBe('unknown')
          assert(malformed.kind === 'unknown')
          // The strict client codec may turn the malformed value into a
          // carrier failure; the outcome must still be unknown with no id.
          expect(typeof malformed.code).toBe('string')
          expect(malformed.code.length).toBeGreaterThan(0)
          expect('commandId' in malformed ? malformed.commandId : undefined,
            'a malformed execution fabricates no command id').toBeUndefined()
          malformedExecutionCode = malformed.code
        })
        expect(executions, 'the malformed execution must not be replayed').toBe(1)
        let closedExecutions = 0
        const projectionGate = Promise.withResolvers<void>()
        const projectionSeen = Promise.withResolvers<void>()
        await withFetch(async (input, init) => {
          if (methodOf(init) === 'commands/execute') closedExecutions += 1
          if (methodOf(init) === 'session/projections') {
            const response = await originalFetch(input, init)
            projectionSeen.resolve()
            await Promise.race([projectionGate.promise, abortPromise(init?.signal)])
            return response
          }
          return await originalFetch(input, init)
        }, async () => {
          const selecting = session.selectPlanMode(true)
          await projectionSeen.promise
          const closing = session.close()
          projectionGate.resolve()
          expect(await selecting).toMatchObject({ kind: 'unknown', code: 'NATIVE_CONFIG_READBACK_STALE' })
          await closing
        })
        expect(closedExecutions).toBe(1)
        pass('config-negative-readbacks', {
          canonicalPermissionError: true,
          permissionEffectObserved: true,
          noncanonicalPermissionBlocked: true,
          canonicalPlanError: true,
          planEffectObserved: true,
          noncanonicalPlanBlocked: true,
          postDispatchWireErrorUnknown: true,
          projectionsAfterCommandError: 0,
          missing: true,
          closed: true,
          permissionCommandId: permissionHandlerCommandId,
          planCommandId: planHandlerCommandId,
          readbackCommandIds: [permissionReadbackCommandId, planReadbackCommandId],
          postDispatchCommandId: postDispatchResult.commandId ?? null,
          genericDomainErrorUnknown: true,
          genericDomainErrorCode: genericFailureCode ?? null,
          malformedExecutionUnknown: true,
          malformedExecutionCode: malformedExecutionCode ?? null,
        })
      } finally {
        globalThis.fetch = originalFetch
        await client?.close()
        await scene.stopHost(host)
      }
    }

    // Historical ACKs survive generation replacement while current commands/readbacks do not.
    {
      const host = await scene.startHost({ scenario: 'foreground-tool', reasoningEffort: true })
      let client: NativeClient | undefined
      let mux: NativeMuxControl | undefined
      const originalFetch = globalThis.fetch
      const releases: Array<() => void> = []
      let invalidated = false
      let invalidatedProjections = 0
      let invalidatedExecutions = 0
      const holdMethods = (methods: readonly string[], expected: number): { readonly seen: Promise<void>; readonly release: () => void } => {
        const gate = Promise.withResolvers<void>()
        const seen = Promise.withResolvers<void>()
        let held = 0
        releases.push(gate.resolve)
        globalThis.fetch = async (input, init) => {
          const method = methodOf(init)
          if (invalidated && method === 'session/projections') invalidatedProjections += 1
          if (invalidated && method === 'commands/execute') invalidatedExecutions += 1
          const response = await originalFetch(input, init)
          if (method !== undefined && methods.includes(method)) {
            held += 1
            if (held === expected) seen.resolve()
            await gate.promise
          }
          return response
        }
        return { seen: seen.promise, release: gate.resolve }
      }
      const replaceGeneration = async (label: string): Promise<void> => {
        const socket = defined(await waitFor(`${label}: Native mux socket`,
          () => mux?.opens().findLast(open => open.socket.readyState === 1)?.socket, value => value !== undefined), `${label}: Native mux socket`)
        const before = ok(client!.status(), `${label}: status before replacement`)
        mux!.terminate(socket)
        await waitFor(`${label}: replacement generation`, () => {
          const status = client!.status()
          return status.kind === 'ok' && status.value.transport === 'connected' && status.value.generationId !== before.generationId
        }, value => value)
      }
      try {
        client = await attach(scene, host)
        mux = await installNativeMuxControl(evidence.nativeEntry, host.ready.localHost.origin!)
        const { sessionId, session } = await createSession(scene, client, 'ack-currentness')
        const renameHold = holdMethods(['session/rename'], 1)
        const renaming = session.rename('native historical title')
        await settleWithin(renameHold.seen, 'rename ACK hold')
        const modelHold = holdMethods(['session/selectModel'], 1)
        const selectingModel = session.selectModel({ provider: 'c1-qualification', model: 'c1', reasoningEffort: 'low' })
        await settleWithin(modelHold.seen, 'model ACK hold')
        const presetHold = holdMethods(['agentPresets/select'], 1)
        const selectingPreset = session.selectPreset('standard')
        await settleWithin(presetHold.seen, 'preset ACK hold')
        const permissionHold = holdMethods(['commands/execute'], 1)
        const selectingPermission = session.selectPermissionPreset('read-only')
        await settleWithin(permissionHold.seen, 'permission command hold')
        const planHold = holdMethods(['commands/execute'], 1)
        const selectingPlan = session.selectPlanMode(true)
        await settleWithin(planHold.seen, 'Plan command hold')
        const configurationHold = holdMethods(['session/projections'], 1)
        const readingConfiguration = client.readConfiguration(sessionId)
        await settleWithin(configurationHold.seen, 'configuration projection hold')
        await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'permission/preset' && event.data?.preset === 'read-only',
          'permission effect before held command response')
        await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'plan/mode' && event.data?.active === true,
          'Plan effect before held command response')
        await replaceGeneration('ACK/currentness')
        invalidated = true
        for (const release of releases) release()
        const [renamed, model, preset, permission, plan, configuration] = await Promise.all([
          renaming, selectingModel, selectingPreset, selectingPermission, selectingPlan, readingConfiguration,
        ])
        expect(renamed.kind, resultSummary(renamed)).toBe('committed')
        expect(renamed).toMatchObject({ kind: 'committed', value: { title: 'native historical title' } })
        expect(model.kind, resultSummary(model)).toBe('committed')
        expect(model).toMatchObject({ kind: 'committed', value: { provider: 'c1-qualification', model: 'c1', reasoningEffort: 'low' } })
        expect(preset.kind, resultSummary(preset)).toBe('committed')
        expect(preset).toMatchObject({ kind: 'committed', value: 'standard' })
        expect(permission).toMatchObject({ kind: 'unknown', code: 'NATIVE_CONFIG_READBACK_STALE' })
        expect(plan).toMatchObject({ kind: 'unknown', code: 'NATIVE_CONFIG_READBACK_STALE' })
        expect(invalidatedExecutions, 'no command may be dispatched after generation replacement').toBe(0)
        expect(invalidatedProjections, 'no projection read may be dispatched after generation replacement').toBe(0)
        expect(configuration.kind).toBe('stale')

        invalidated = false
        invalidatedProjections = 0
        invalidatedExecutions = 0
        await client.close()
        client = await attach(scene, host)
        mux.dispose()
        mux = await installNativeMuxControl(evidence.nativeEntry, host.ready.localHost.origin!)
        const reopened = ok(await client.openSession(sessionId), 'reopen for projection currentness')
        const projectionCut = (scene.sessionEvents(sessionId) ?? []).length
        const permissionProjectionHold = holdMethods(['session/projections'], 1)
        const restoringPermission = reopened.selectPermissionPreset('workspace-write')
        await settleWithin(permissionProjectionHold.seen, 'permission projection hold')
        const planProjectionHold = holdMethods(['session/projections'], 1)
        const disablingPlan = reopened.selectPlanMode(false)
        await settleWithin(planProjectionHold.seen, 'Plan projection hold')
        await scene.waitForSessionEvent(sessionId, projectionCut,
          event => event.type === 'permission/preset' && event.data?.preset === 'workspace-write',
          'permission effect before held projection response')
        await scene.waitForSessionEvent(sessionId, projectionCut,
          event => event.type === 'plan/mode' && event.data?.active === false,
          'Plan effect before held projection response')
        await replaceGeneration('projection currentness')
        permissionProjectionHold.release()
        planProjectionHold.release()
        const [permissionReadback, planReadback] = await Promise.all([restoringPermission, disablingPlan])
        expect(permissionReadback).toMatchObject({ kind: 'unknown', code: 'NATIVE_CONFIG_READBACK_STALE' })
        expect(planReadback).toMatchObject({ kind: 'unknown', code: 'NATIVE_CONFIG_READBACK_STALE' })

        const catalogHold = holdMethods(['session/modelCatalog'], 1)
        const heldCatalog = client.modelCatalog()
        await settleWithin(catalogHold.seen, 'catalog response hold before generation replacement')
        await replaceGeneration('catalog currentness')
        expect(reopened.snapshot()).toMatchObject({ kind: 'stale' })
        catalogHold.release()
        const staleCatalog = await settleWithin(heldCatalog, 'held catalog settlement after generation replacement', 30_000)
        expect(staleCatalog.kind, resultSummary(staleCatalog)).toBe('stale')
        const currentCatalog = ok(await client.modelCatalog(), 'independent catalog on the current generation')
        expect(currentCatalog.groups.some(group => group.id === 'c1-qualification')).toBe(true)

        // A pre-aborted caller signal must not dispatch the passive read.
        const preAborted = new AbortController()
        preAborted.abort(new Error('qualification: pre-aborted root read'))
        const preAbortFollows = mux.opens().filter(open => open.endpoint === 'session/follow').length
        const preAbortedInfo = await client.readSessionInfo(sessionId, { signal: preAborted.signal })
        expect(preAbortedInfo.kind, resultSummary(preAbortedInfo)).toBe('not-dispatched')
        expect(mux.opens().filter(open => open.endpoint === 'session/follow').length).toBe(preAbortFollows)

        // The held unary configuration read above is the representative
        // generation-fenced root read; a new-generation header read proves the
        // same admission serves a fresh root read without another per-method
        // hold (the accepted plan explicitly avoids that matrix).
        const currentHeader = ok(await client.readSessionInfo(sessionId), 'header on the replacement generation')
        expect(currentHeader.sessionId).toBe(sessionId)
        pass('ack-and-readback-currentness', {
          historicalAcks: ['rename', 'selectModel', 'selectPreset'],
          commandResults: [permission.kind, plan.kind],
          configuration: configuration.kind,
          projectionResults: [permissionReadback.kind, planReadback.kind],
          catalogCurrentness: { held: staleCatalog.kind, current: currentCatalog.groups.length, staleHandle: reopened.snapshot().kind },
        })
      } finally {
        for (const release of releases) release()
        globalThis.fetch = originalFetch
        mux?.dispose()
        await client?.close()
        await scene.stopHost(host)
      }
    }

    // A discovery hold invalidated before dispatch must not enter the command handler.
    {
      const host = await scene.startHost({ scenario: 'foreground-tool' })
      let client: NativeClient | undefined
      const originalFetch = globalThis.fetch
      const gate = Promise.withResolvers<void>()
      const releases: Array<() => void> = [gate.resolve]
      let selecting: Promise<NativeResultLike<NativePermissionSelection>> | undefined
      try {
        client = await attach(scene, host)
        const { session } = await createSession(scene, client, 'discovery-close')
        const seen = Promise.withResolvers<void>()
        let executions = 0
        globalThis.fetch = async (input, init) => {
          const method = methodOf(init)
          if (method === 'commands/execute') executions += 1
          const response = await originalFetch(input, init)
          if (method === 'commands/list') {
            seen.resolve()
            await gate.promise
          }
          return response
        }
        selecting = session.selectPermissionPreset('read-only')
        await settleWithin(seen.promise, 'held permission discovery')
        await session.close()
        gate.resolve()
        expect(await selecting).toMatchObject({ kind: 'closed' })
        expect(executions, 'an invalidated discovery must not dispatch a command').toBe(0)

        const rootClient = client
        const rootCatalogGate = Promise.withResolvers<void>()
        const rootCatalogSeen = Promise.withResolvers<void>()
        releases.push(rootCatalogGate.resolve)
        let rootCatalogDispatches = 0
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) !== 'session/modelCatalog') return await originalFetch(input, init)
          rootCatalogDispatches += 1
          const response = await originalFetch(input, init)
          rootCatalogSeen.resolve()
          await Promise.race([rootCatalogGate.promise, abortPromise(init?.signal)])
          return response
        }
        const heldRootCatalog = rootClient.modelCatalog()
        await settleWithin(rootCatalogSeen.promise, 'held root catalog')
        const closingRoot = rootClient.close()
        rootCatalogGate.resolve()
        const closedCatalog = await settleWithin(heldRootCatalog, 'held root catalog settlement', 30_000)
        expect(closedCatalog.kind, resultSummary(closedCatalog)).toBe('closed')
        await closingRoot
        const catalogAfterClose = await rootClient.modelCatalog()
        expect(catalogAfterClose.kind).toBe('closed')
        expect(rootCatalogDispatches, 'a closed root must not dispatch another catalog read').toBe(1)
        pass('pre-execute-discovery-invalidation', { executions })
        pass('catalog-root-close-currentness', {
          held: closedCatalog.kind,
          afterClose: catalogAfterClose.kind,
          dispatches: rootCatalogDispatches,
        })
      } finally {
        for (const release of releases) release()
        globalThis.fetch = originalFetch
        if (selecting !== undefined) await Promise.allSettled([selecting])
        try { await client?.close() } finally { await scene.stopHost(host) }
      }
    }

    // Create outcomes keep a real published identity, a definite pre-effect
    // rejection, and an unproven domain failure as distinct facts.
    {
      const host = await scene.startHost({ scenario: 'long-turn' })
      let client: NativeClient | undefined
      const originalFetch = globalThis.fetch
      try {
        client = await attach(scene, host)
        const workspacePath = join(scene.workDir, 'native-workspace-create-truth')
        mkdirSync(workspacePath, { recursive: true, mode: 0o700 })
        const workspace = committed(await client.createWorkspace(workspacePath), 'create truth workspace')
        const workspaceId = workspace.workspace.workspaceId
        const anchor = committed(await client.createSession({ workspaceId, agentPreset: 'standard' }), 'started anchor create')
        const anchorSession = ok(await client.openSession(anchor.sessionId), 'started anchor open')
        accepted(await anchorSession.prompt({ content: [{ type: 'text', text: 'ns1 published identity anchor' }] }), 'started anchor prompt')
        await scene.waitForSessionEvent(anchor.sessionId, 0,
          event => event.type === 'turn/start',
          'started anchor turn')

        let createDispatches = 0
        let publishedId: string | undefined
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) !== 'session/create') return await originalFetch(input, init)
          createDispatches += 1
          const response = await originalFetch(input, init)
          return await rewriteRemoteResponse(response, payload => {
            publishedId = payload.result?.value?.sessionId
            assert(typeof publishedId === 'string' && publishedId !== '')
            payload.result.ok = false
            payload.result.error = {
              code: 'session/workspace-attach-failed',
              message: 'the Session was published but its workspace attachment failed',
              details: { sessionId: publishedId, workspaceId },
            }
            delete payload.result.value
          })
        }
        const partial = await client.createSession({
          workspaceId,
          sessionId: anchor.sessionId,
          agentPreset: 'standard',
        })
        expect(partial.kind, resultSummary(partial)).toBe('published-with-error')
        assert(partial.kind === 'published-with-error')
        expect(partial.requestedSessionId).toBe(anchor.sessionId)
        expect(partial.sessionId).toBe(publishedId)
        expect(partial.sessionId).not.toBe(anchor.sessionId)
        expect(partial.code).toBe('session/workspace-attach-failed')
        expect(createDispatches, 'a partial create must dispatch exactly once').toBe(1)
        const partialRoster = ok(await client.listSessions(), 'roster after partial publication')
        expect(partialRoster.some(row => row.sessionId === partial.sessionId)).toBe(true)

        createDispatches = 0
        let ambiguousId: string | undefined
        let ambiguousRequestedId: string | undefined
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) !== 'session/create') return await originalFetch(input, init)
          createDispatches += 1
          if (typeof init?.body === 'string') {
            const message = JSON.parse(init.body) as {
              readonly payload?: { readonly args?: { readonly request?: { readonly sessionId?: unknown } } }
            }
            const requested = message.payload?.args?.request?.sessionId
            if (typeof requested === 'string') ambiguousRequestedId = requested
          }
          const response = await originalFetch(input, init)
          return await rewriteRemoteResponse(response, payload => {
            ambiguousId = payload.result?.value?.sessionId
            assert(typeof ambiguousId === 'string' && ambiguousId !== '')
            payload.result.ok = false
            payload.result.error = {
              code: 'agent-preset/invalid',
              message: 'the preset setup failed after publication',
              details: { agentPreset: 'standard', reason: 'controlled' },
            }
            delete payload.result.value
          })
        }
        const ambiguous = await client.createSession({ workspaceId, agentPreset: 'standard' })
        expect(ambiguous.kind, resultSummary(ambiguous)).toBe('unknown')
        assert(ambiguous.kind === 'unknown')
        assert(typeof ambiguousRequestedId === 'string' && ambiguousRequestedId !== '')
        expect(ambiguous.requestedSessionId).toBe(ambiguousRequestedId)
        expect(ambiguous).not.toHaveProperty('sessionId')
        expect(ambiguous.code).toBe('agent-preset/invalid')
        expect(createDispatches, 'an unproven create must not be retried').toBe(1)
        const ambiguousRoster = ok(await client.listSessions(), 'roster after ambiguous create')
        expect(ambiguousRoster.some(row => row.sessionId === ambiguousId)).toBe(true)

        const controlledWorkspacePath = join(scene.workDir, 'native-workspace-create-truth-controlled')
        mkdirSync(controlledWorkspacePath, { recursive: true, mode: 0o700 })
        let workspaceDispatches = 0
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) !== 'workspace/create') return await originalFetch(input, init)
          workspaceDispatches += 1
          const response = await originalFetch(input, init)
          return await rewriteRemoteResponse(response, payload => {
            payload.result.ok = false
            payload.result.error = {
              code: 'workspace/invalid-path',
              message: 'controlled failure after the registry create',
              details: { path: controlledWorkspacePath },
            }
            delete payload.result.value
          })
        }
        const workspaceUnknown = await client.createWorkspace(controlledWorkspacePath)
        expect(workspaceUnknown.kind, resultSummary(workspaceUnknown)).toBe('unknown')
        assert(workspaceUnknown.kind === 'unknown')
        expect(workspaceDispatches, 'an unproven Workspace create must not be retried').toBe(1)
        const afterWorkspace = ok(await client.listWorkspaces(), 'Workspace roster after controlled invalid-path')
        expect(afterWorkspace.items.some(row => row.path === controlledWorkspacePath)).toBe(true)

        globalThis.fetch = originalFetch
        const beforeRejects = ok(await client.listSessions(), 'roster before missing-Workspace create')
        const missing = await client.createSession({ workspaceId: 'workspace-missing', agentPreset: 'standard' })
        expect(missing.kind, resultSummary(missing)).toBe('rejected')
        assert(missing.kind === 'rejected')
        expect(missing).toMatchObject({ code: 'workspace/not-found' })
        const afterRejects = ok(await client.listSessions(), 'roster after missing-Workspace create')
        expect(afterRejects.map(row => row.sessionId)).toEqual(beforeRejects.map(row => row.sessionId))
        pass('create-truth', {
          partial: {
            kind: partial.kind,
            requestedSessionId: partial.requestedSessionId,
            sessionId: partial.sessionId,
            distinctIdentity: partial.sessionId !== partial.requestedSessionId,
            code: partial.code,
            dispatched: 1,
          },
          ambiguous: {
            kind: ambiguous.kind,
            requestedSessionId: ambiguous.requestedSessionId,
            publishedClaimAbsent: !('sessionId' in ambiguous),
            code: ambiguous.code,
            actualInRoster: ambiguousRoster.some(row => row.sessionId === ambiguousId),
          },
          workspace: { kind: workspaceUnknown.kind, code: workspaceUnknown.code, listed: afterWorkspace.items.some(row => row.path === controlledWorkspacePath) },
          missingWorkspace: { kind: missing.kind, code: missing.code, noNewSession: afterRejects.length === beforeRejects.length },
        })
      } finally {
        globalThis.fetch = originalFetch
        await client?.close()
        await scene.stopHost(host)
      }
    }

    // Original O5 A/B supersession, dropped ACK and real competing targets.
    {
      const host = await scene.startHost({ scenario: 'foreground-tool', reasoningEffort: true })
      let client: NativeClient | undefined
      const originalFetch = globalThis.fetch
      const releases: Array<() => void> = []
      const operations: Array<Promise<unknown>> = []
      let executions = 0
      const holdOne = async <T>(method: string, operation: () => Promise<T>): Promise<{ readonly result: Promise<T>; readonly release: () => void }> => {
        const gate = Promise.withResolvers<void>()
        const seen = Promise.withResolvers<void>()
        releases.push(gate.resolve)
        let held = 0
        globalThis.fetch = async (input, init) => {
          const actual = methodOf(init)
          if (actual === 'commands/execute') executions += 1
          const response = await originalFetch(input, init)
          if (actual === method && held === 0) {
            held += 1
            seen.resolve()
            await gate.promise
          }
          return response
        }
        const result = operation()
        operations.push(result)
        await settleWithin(seen.promise, `held ${method}`)
        return { result, release: gate.resolve }
      }
      try {
        client = await attach(scene, host)
        const { sessionId, session } = await createSession(scene, client, 'o5-root')
        const sibling = ok(await client.openSession(sessionId), 'open O5 sibling')

        const renameA = await holdOne('session/rename', () => session.rename('A title'))
        committed(await sibling.rename('B title'), 'later rename B')
        renameA.release()
        expect(committed(await renameA.result, 'original rename A')).toMatchObject({ title: 'A title' })
        expect(ok(await client.readConfiguration(sessionId), 'configuration after rename B').title).toBe('B title')

        const modelA = await holdOne('session/selectModel', () => session.selectModel({ provider: 'c1-qualification', model: 'c1', reasoningEffort: 'low' }))
        committed(await sibling.selectModel({ provider: 'c1-qualification', model: 'c1', reasoningEffort: 'high' }), 'later model B')
        modelA.release()
        expect(committed(await modelA.result, 'original model A')).toMatchObject({ reasoningEffort: 'low' })
        expect(ok(await client.readConfiguration(sessionId), 'configuration after model B').currentModel).toMatchObject({ reasoningEffort: 'high' })

        const presetA = await holdOne('agentPresets/select', () => session.selectPreset('minimal'))
        committed(await sibling.selectPreset('ptc'), 'later preset B')
        presetA.release()
        expect(committed(await presetA.result, 'original preset A')).toBe('minimal')
        expect(ok(await client.readConfiguration(sessionId), 'configuration after preset B').agentPreset).toBe('ptc')

        executions = 0
        let droppedDispatches = 0
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) === 'session/rename') {
            droppedDispatches += 1
            await originalFetch(input, init)
            throw new Error('lost mutation ACK')
          }
          return await originalFetch(input, init)
        }
        expect((await session.rename('dropped title')).kind).toBe('unknown')
        expect(droppedDispatches, 'a dropped ACK must not be replayed').toBe(1)
        expect(ok(await client.readConfiguration(sessionId), 'configuration after dropped ACK').title).toBe('dropped title')

        executions = 0
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) === 'commands/execute') executions += 1
          return await originalFetch(input, init)
        }
        expect(await session.selectPermissionPreset('not-a-preset')).toMatchObject({ kind: 'rejected', code: 'NATIVE_PERMISSION_PRESET_UNKNOWN' })
        expect(executions, 'a missing catalog identity must not dispatch').toBe(0)

        executions = 0
        const permissionA = await holdOne('commands/execute', () => session.selectPermissionPreset('read-only'))
        committed(await sibling.selectPermissionPreset('workspace-write'), 'later permission B')
        permissionA.release()
        expect(await permissionA.result).toMatchObject({ kind: 'unknown', code: 'NATIVE_CONFIG_READBACK_MISMATCH' })
        expect(executions, 'competing permission targets must not be replayed').toBe(2)

        executions = 0
        const planA = await holdOne('commands/execute', () => session.selectPlanMode(true))
        committed(await sibling.selectPlanMode(false), 'later Plan B')
        planA.release()
        expect(await planA.result).toMatchObject({ kind: 'unknown', code: 'NATIVE_CONFIG_READBACK_MISMATCH' })
        expect(executions, 'competing Plan targets must not be replayed').toBe(2)

        pass('o5-root-evidence', {
          rename: { original: 'A title', current: 'B title' },
          model: { original: 'low', current: 'high' },
          preset: { original: 'minimal', current: 'ptc' },
          droppedAck: { dispatches: droppedDispatches, effect: 'dropped title' },
          missingCatalogDispatches: 0,
          competingTargets: { permissionDispatches: 2, planDispatches: 2 },
        })
      } finally {
        for (const release of releases) release()
        globalThis.fetch = originalFetch
        await Promise.allSettled(operations)
        try { await client?.close() } finally { await scene.stopHost(host) }
      }
    }

    // A pending official submission resolves from its accepted echo without dispatching history.
    {
      const host = await scene.startHost({ scenario: 'long-turn' })
      let client: NativeClient | undefined
      const promptGate = Promise.withResolvers<void>()
      const originalFetch = globalThis.fetch
      let pendingRequestId: string | undefined
      let promptPayload: unknown
      let pageCalls = 0
      let promptHeld = false
      const callbackIds: string[] = []
      let callbackCountAtPromptDispatch = -1
      globalThis.fetch = async (input, init) => {
        const method = methodOf(init)
        if (method === 'session/page') pageCalls += 1
        // Capture the request id from the request BEFORE dispatch: the
        // acceptance proof can arrive on the session stream before the HTTP
        // receipt, so observing only after the response races the echo
        // retirement frame.
        if (pendingRequestId === undefined && method === 'session/prompt' && typeof init?.body === 'string') {
          promptPayload = JSON.parse(init.body)
          callbackCountAtPromptDispatch = callbackIds.length
          const requestId = requestIdOfPayload(promptPayload)
          if (requestId !== undefined) pendingRequestId = requestId
        }
        const response = await originalFetch(input, init)
        if (!promptHeld && method === 'session/prompt' && pendingRequestId !== undefined) {
          promptHeld = true
          await promptGate.promise
        }
        return response
      }
      try {
        client = await attach(scene, host)
        const { sessionId, session } = await createSession(scene, client, 'accepted-echo')
        // The accepted echo can be published and retired inside one polling
        // gap, so record every observed publication instead of relying only on
        // the current snapshot.
        const observedEchoes = new Set<string>()
        let echoResolution: Promise<NativePromptResolutionResult> | undefined
        const offEcho = session.subscribe(result => {
          if (result.kind !== 'ok' || pendingRequestId === undefined || echoResolution !== undefined) return
          for (const submission of result.value.snapshot.pendingSubmissions) {
            observedEchoes.add(submission.requestId)
            // Capture the accepted-echo resolution in the SAME notification
            // that publishes it: the durable user message retires the echo on
            // the next timer frame, and a later resolve would race it.
            if (submission.requestId === pendingRequestId) echoResolution = client!.resolvePrompt(sessionId, pendingRequestId)
          }
        })
        const prompting = session.prompt({
          content: [{ type: 'text', text: 'native accepted echo' }],
          onRequestId: requestId => { callbackIds.push(requestId) },
        })
        const requestId = defined(await waitFor('pending Native request id', () => pendingRequestId, value => value !== undefined, 15_000)
          .catch(error => { throw new Error(`${error instanceof Error ? error.message : String(error)}; payload=${JSON.stringify(promptPayload)}`) }), 'pending Native request id')
        expect(callbackCountAtPromptDispatch, 'the callback must record the minted id synchronously before the business prompt is dispatched').toBe(1)
        expect(callbackIds, 'the callback observes exactly the official request id').toEqual([requestId])
        await waitFor('accepted Native echo', () => {
          const snapshot = session.snapshot()
          return observedEchoes.has(requestId)
            || (snapshot.kind === 'ok' && snapshot.value.pendingSubmissions.some(submission => submission.requestId === requestId))
        }, value => value, 15_000)
        const echo = resolved(await (echoResolution ?? client!.resolvePrompt(sessionId, requestId)), 'resolve accepted echo')
        offEcho()
        expect(echo).toEqual({ source: 'accepted-echo', requestId })
        expect(pageCalls, 'accepted-echo resolution must not dispatch history').toBe(0)
        promptGate.resolve()
        const prompt = accepted(await prompting, 'accepted-echo prompt')
        expect(prompt.requestId).toBe(requestId)
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'long-turn-held' && event.sessionId === sessionId, 'accepted-echo held turn')
        const runningState = ok(await client.readSessionState(sessionId), 'running state before bounded wait')
        expect(runningState.running).toBe(true)
        const waitCursor = runningState.cursor
        const boundedWait = ok(await client.waitSession(sessionId, { timeoutMs: 1500, maxMessages: 1, afterSeq: -1 }), 'bounded running wait')
        expect(boundedWait.reason).toBe('timeout')
        expect(boundedWait.state.active).toBe(true)
        expect(boundedWait.state.running).toBe(true)
        expect(boundedWait.state.cursor).toBe(waitCursor)
        expect(boundedWait.output.records.length).toBeLessThanOrEqual(1)
        expect(typeof boundedWait.output.truncated).toBe('boolean')

        const currentFetch = globalThis.fetch
        const waitMethods: string[] = []
        let waitDispatchSignal: AbortSignal | undefined
        globalThis.fetch = async (input, init) => {
          const method = methodOf(init)
          if (method !== undefined) waitMethods.push(method)
          if (method === 'session/wait') waitDispatchSignal = init?.signal ?? undefined
          return await currentFetch(input, init)
        }
        const waitAbort = new AbortController()
        let abortedWait: NativeResultLike<NativeSessionWaitResult> | undefined
        try {
          const pending = client.waitSession(sessionId, { timeoutMs: 30_000, maxMessages: 1, signal: waitAbort.signal })
          await waitFor('long wait dispatch witness', () => waitDispatchSignal, value => value !== undefined, 15_000)
          waitAbort.abort(new Error('qualification: caller aborted wait'))
          abortedWait = await settleWithin(pending, 'caller-aborted wait settlement', 30_000)
        } finally {
          globalThis.fetch = currentFetch
        }
        const settledWait = defined(abortedWait, 'caller-aborted wait result')
        expect(settledWait.kind, resultSummary(settledWait)).toBe('unavailable')
        expect(settledWait.kind === 'unavailable' ? settledWait.code : undefined).toBe('NATIVE_READ_CANCELLED')
        expect(waitDispatchSignal?.aborted, 'the official wait must carry the caller cancellation signal').toBe(true)
        expect(waitMethods.filter(method => method === 'session/wait').length).toBe(1)
        expect(waitMethods.some(method => method === 'session/cancel' || method === 'session/stop'),
          'a wait cancellation must never cancel or stop the Agent').toBe(false)
        const stillRunning = ok(await client.readSessionState(sessionId), 'state after caller-aborted wait')
        expect(stillRunning.running).toBe(true)
        pass('state-wait', {
          sessionId,
          waitCursor,
          boundedReason: boundedWait.reason,
          boundedRecords: boundedWait.output.records.length,
          abortedWait: settledWait.kind,
          waitDispatches: 1,
          agentStillRunning: true,
        })
        writeFileSync(host.holdReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const terminal = await waitForPromptTerminal(scene, sessionId, requestId, 'accepted-echo prompt')
        pass('accepted-echo-resolution', {
          sessionId,
          requestId,
          pageCalls,
          terminal,
          callback: { count: callbackIds.length, idMatched: callbackIds[0] === requestId, callbackBeforeDispatch: callbackCountAtPromptDispatch === 1 },
        })
      } finally {
        promptGate.resolve()
        globalThis.fetch = originalFetch
        await client?.close()
        await scene.stopHost(host)
      }
    }

    // 3. Held queue/steer and exact cancellation, each on its own real Host generation.
    {
      const host = await scene.startHost({ scenario: 'long-turn' })
      let client: NativeClient | undefined
      const originalFetch = globalThis.fetch
      const releases: Array<() => void> = []
      const operations: Array<Promise<unknown>> = []
      try {
        client = await attach(scene, host)
        const { sessionId, session: initialSession } = await createSession(scene, client, 'queue')
        let session = initialSession
        const first = accepted(await session.prompt({ content: [{ type: 'text', text: 'native held turn' }] }), 'held prompt')
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'long-turn-held' && event.sessionId === sessionId, 'held Native turn')
        const liveState = ok(await client.readSessionState(sessionId), 'live running Session state')
        expect(liveState.active).toBe(true)
        expect(liveState.running).toBe(true)
        expect(liveState.queue).toEqual([])
        const queuedCallbackIds: string[] = []
        const queued = accepted(await session.prompt({
          content: [{ type: 'text', text: 'native queued then steered' }],
          onRequestId: requestId => { queuedCallbackIds.push(requestId) },
        }), 'queued prompt')
        expect(queuedCallbackIds, 'the queued prompt callback observes its own official request id').toEqual([queued.requestId])
        const queuedEvent = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'agent/inbox/spliced' && event.data?.target === 'next-turn'
            && (event.data?.inserted ?? []).some((item: Record<string, any>) => item?.source?.rpcId === queued.requestId),
          'queued occurrence')
        const item = (queuedEvent.data?.inserted ?? []).find((entry: Record<string, any>) => entry?.source?.rpcId === queued.requestId) as Record<string, any>
        expect(item.id).toBeTypeOf('string')
        const queuedState = ok(await client.readSessionState(sessionId), 'queued Session state')
        const queuedItem = defined(queuedState.queue?.find(entry => entry.rpcId === queued.requestId), 'queued state item')
        expect(queuedItem.id).toBe(String(item.id))
        expect(queuedItem.placement).toBe('queued')
        expect(JSON.stringify(queuedItem.content)).toContain('native queued then steered')
        await session.close()
        const inboxResolution = resolved(await client.resolvePrompt(sessionId, queued.requestId, {
          maxMessages: 1,
          pageLimit: 100,
        }), 'resolve inbox-only queued prompt from the passive root after handle close')
        expect(inboxResolution).toEqual({
          source: 'inbox-insertion',
          requestId: queued.requestId,
          messageId: item.id,
          target: 'next-turn',
          seq: queuedEvent.seq,
        })
        session = ok(await client.openSession(sessionId), 'reopen queued Session for steer')
        acceptedVoid(await session.updateQueue(String(item.id), { kind: 'steer' }), 'updateQueue steer')
        await scene.waitForSessionEvent(sessionId, eventIndex(durableEvents(scene, sessionId), queuedEvent) + 1,
          event => event.type === 'agent/inbox/spliced' && event.data?.target === 'next-step'
            && (event.data?.inserted ?? []).some((entry: Record<string, any>) => entry?.id === item.id),
          'steered occurrence')
        const steeredState = ok(await client.readSessionState(sessionId), 'steered Session state')
        expect(defined(steeredState.queue?.find(entry => entry.id === String(item.id)), 'steered state item').placement).toBe('steering')
        const gate = Promise.withResolvers<void>()
        const seen = Promise.withResolvers<void>()
        releases.push(gate.resolve)
        let held = 0
        globalThis.fetch = async (input, init) => {
          const method = methodOf(init)
          const response = await originalFetch(input, init)
          if (method === 'commands/execute' && held === 0) {
            held += 1
            seen.resolve()
            await gate.promise
          }
          return response
        }
        const sibling = ok(await client.openSession(sessionId), 'open queued Plan sibling')
        const oppositePendingA = session.selectPlanMode(false)
        operations.push(oppositePendingA)
        await settleWithin(seen.promise, 'held opposite pending Plan command')
        const queuedPlan = committed(await sibling.selectPlanMode(true), 'queued opposite Plan target')
        expect(queuedPlan).toEqual({ active: false, pending: true })
        gate.resolve()
        expect(await oppositePendingA).toMatchObject({ kind: 'unknown', code: 'NATIVE_CONFIG_READBACK_MISMATCH' })
        const cancelledPlan = committed(await sibling.selectPlanMode(false), 'cancel opposite pending Plan target')
        expect(cancelledPlan).toEqual({ active: false, pending: false })
        writeFileSync(host.holdReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const firstTerminal = await waitForPromptTerminal(scene, sessionId, first.requestId, 'held prompt')
        const queuedTerminal = await waitForPromptTerminal(scene, sessionId, queued.requestId, 'steered prompt')
        const pageWitness: Array<{ request: Record<string, any>; cursor: number; hasMore: boolean; firstEventSeq?: number }> = []
        const witnessFetch = globalThis.fetch
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) !== 'session/page' || typeof init?.body !== 'string') return await witnessFetch(input, init)
          const message = JSON.parse(init.body) as Record<string, any>
          const request = message.payload?.args?.request as Record<string, any>
          const response = await witnessFetch(input, init)
          const payload = await response.clone().json() as Record<string, any>
          const value = payload.result?.value
          const records = Array.isArray(value?.records) ? value.records as Record<string, any>[] : []
          const firstEvent = records.find(entry => entry?.type === 'event')
          pageWitness.push({
            request,
            cursor: Number(value?.cursor),
            hasMore: value?.hasMore === true,
            ...firstEvent?.event?.seq === undefined ? {} : { firstEventSeq: Number(firstEvent.event.seq) },
          })
          return response
        }
        let firstResolution: NativePromptResolution
        try {
          firstResolution = resolved(await client.resolvePrompt(sessionId, first.requestId, { maxMessages: 1, pageLimit: 100 }), 'resolve held prompt')
        } finally {
          globalThis.fetch = witnessFetch
        }
        const queuedResolution = resolved(await client.resolvePrompt(sessionId, queued.requestId, { maxMessages: 1, pageLimit: 100 }), 'resolve steered prompt')
        expect(firstResolution).toMatchObject({ source: 'user-message', requestId: first.requestId, messageId: firstTerminal.messageId, turn: firstTerminal.turn })
        expect(queuedResolution).toMatchObject({ source: 'user-message', requestId: queued.requestId, messageId: queuedTerminal.messageId, turn: queuedTerminal.turn })
        expect(firstResolution.source === 'user-message' ? firstResolution.step : undefined).toBe(promptStepNumber(scene, sessionId, first.requestId))
        expect(queuedResolution.source === 'user-message' ? queuedResolution.step : undefined).toBe(promptStepNumber(scene, sessionId, queued.requestId))
        expect(pageWitness.length, 'the completed positive must read the real fixed cut over at least two pages').toBeGreaterThanOrEqual(2)
        const [firstPage, ...laterPages] = pageWitness
        expect(firstPage?.request).toMatchObject({ address: { kind: 'session', sessionId }, maxMessages: 1 })
        expect(firstPage?.request).not.toHaveProperty('throughSeq')
        expect(firstPage?.request).not.toHaveProperty('beforeSeq')
        const fixedCut = firstPage?.cursor
        for (const [index, page] of laterPages.entries()) {
          const previous = index === 0 ? firstPage : laterPages[index - 1]
          expect(page.request.throughSeq, `page ${String(index + 2)} must reuse the first response cursor`).toBe(fixedCut)
          expect(page.request.beforeSeq, `page ${String(index + 2)} must advance before the previous page's earliest durable event`).toBe(previous?.firstEventSeq)
        }
        expect(pageWitness.at(-1)?.hasMore, 'the witness must reach the real end of the fixed cut').toBe(false)
        const unresolved = await client.resolvePrompt(sessionId, 'missing-request', { maxMessages: 1, pageLimit: 100 })
        expect(unresolved).toMatchObject({ kind: 'unknown', requestId: 'missing-request', code: 'NATIVE_PROMPT_NOT_OBSERVED' })
        const incomplete = await client.resolvePrompt(sessionId, first.requestId, { maxMessages: 1, pageLimit: 1 })
        expect(incomplete).toMatchObject({ kind: 'unknown', requestId: first.requestId, code: 'NATIVE_PROMPT_HISTORY_INCOMPLETE' })

        // Root close over a real held page: the terminal owner still wins and
        // no later page is dispatched.
        let rootClosePageCalls = 0
        let rootCloseHeld = false
        let rootCloseResult: NativePromptResolutionResult | undefined
        const rootCloseGate = Promise.withResolvers<void>()
        const closeFetch = globalThis.fetch
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) !== 'session/page') return await closeFetch(input, init)
          rootClosePageCalls += 1
          const response = await closeFetch(input, init)
          if (rootClosePageCalls === 1) {
            rootCloseHeld = true
            await rootCloseGate.promise
          }
          return response
        }
        try {
          const pendingResolution = client.resolvePrompt(sessionId, first.requestId, { maxMessages: 1, pageLimit: 100 })
          await waitFor('root-close held resolver page', () => rootCloseHeld, value => value, 20_000)
          const rootClose = client.close()
          rootCloseGate.resolve()
          rootCloseResult = await settleWithin(pendingResolution, 'root-close prompt resolution settlement', 30_000)
          await settleWithin(rootClose, 'queue/steer root close settlement', 30_000)
        } finally {
          rootCloseGate.resolve()
          globalThis.fetch = closeFetch
        }
        expect(rootCloseResult?.kind, 'a closed root must publish closed over a matching held page').toBe('closed')
        expect(rootClosePageCalls, 'a closed fixed cut must not request another page').toBe(1)
        pass('queue-steer', {
          sessionId,
          itemId: item.id,
          inboxResolution,
          firstTerminal,
          queuedTerminal,
          firstResolution,
          queuedResolution,
          fixedCut,
          pageRequests: pageWitness.map(page => page.request),
          rootClose: { kind: rootCloseResult?.kind, pageCalls: rootClosePageCalls },
          queuedPlan,
          oppositePendingMismatch: true,
          cancelledPlan,
        })
      } finally {
        for (const release of releases) release()
        globalThis.fetch = originalFetch
        await Promise.allSettled(operations)
        try { await client?.close() } finally { await scene.stopHost(host) }
      }
    }
    {
      const host = await scene.startHost({ scenario: 'long-turn' })
      let client: NativeClient | undefined
      try {
        client = await attach(scene, host)
        const { sessionId, session } = await createSession(scene, client, 'cancel')
        const held = accepted(await session.prompt({ content: [{ type: 'text', text: 'native cancel held' }] }), 'cancel held prompt')
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'long-turn-held' && event.sessionId === sessionId, 'cancel held turn')
        acceptedVoid(await session.cancel(), 'cancel')
        const user = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'user/message' && event.data?.source?.rpcId === held.requestId,
          'cancel durable user')
        const turn = Number(nearestTurnStart(durableEvents(scene, sessionId), user).data?.turn)
        const end = await waitForTurnEnd(scene, sessionId, turn, 'cancelled turn/end')
        expect(end.data?.reason?.kind, 'the official Session cancel route terminates the held Turn as aborted').toBe('aborted')
        writeFileSync(host.holdReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const next = accepted(await session.prompt({ content: [{ type: 'text', text: 'native after cancel' }] }), 'post-cancel prompt')
        const nextTerminal = await waitForPromptTerminal(scene, sessionId, next.requestId, 'post-cancel prompt')
        pass('cancel', { sessionId, heldRequestId: held.requestId, cancelledTurn: turn, turnEndSeq: seqOf(end), nextTerminal })
      } finally {
        await client?.close()
        await scene.stopHost(host)
      }
    }

    // Real fork children exclude the inherited request copy and resolve only their own input.
    {
      const host = await scene.startHost({ scenario: 'foreground-tool' })
      let client: NativeClient | undefined
      let tui: SplitProcessClient | undefined
      try {
        client = await attach(scene, host)
        const { sessionId, session } = await createSession(scene, client, 'fork-resolution')
        const parentRequest = accepted(await session.prompt({ content: [{ type: 'text', text: 'native fork parent request' }] }), 'fork parent prompt')
        await waitForPromptTerminal(scene, sessionId, parentRequest.requestId, 'fork parent prompt')
        const beforeFork = new Set(await scene.sessionIds())
        tui = await scene.startClient({ label: 'native-fork-resolution', ...clientDirectories(scene, 'native-fork-resolution'), sessionId })
        await tui.type('/fork')
        await tui.press('Enter')
        const childId = await scene.waitForNewSessionId(beforeFork, 'Native request-resolution fork child')
        await tui.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === childId, 'request-resolution fork child mounted')
        // The ordinary fork's own canonical cut contains the inherited parent
        // request copy and seed marker, yet the passive root excludes both.
        const forkPageEvents: Record<string, any>[] = []
        const forkFetch = globalThis.fetch
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) !== 'session/page' || typeof init?.body !== 'string') return await forkFetch(input, init)
          const response = await forkFetch(input, init)
          const payload = await response.clone().json() as Record<string, any>
          const records = payload.result?.value?.records
          if (Array.isArray(records)) {
            for (const entry of records as Record<string, any>[]) {
              if (entry?.type === 'event' && typeof entry.event === 'object' && entry.event !== null) forkPageEvents.push(entry.event)
            }
          }
          return response
        }
        let parentResolution: NativePromptResolutionResult
        try {
          parentResolution = await client.resolvePrompt(childId, parentRequest.requestId, { maxMessages: 1, pageLimit: 500 })
        } finally {
          globalThis.fetch = forkFetch
        }
        expect(forkPageEvents.some(event => event.type === 'user/message'
          && event.data?.source?.rpcId === parentRequest.requestId), 'the real fork cut must contain the inherited parent request copy').toBe(true)
        expect(forkPageEvents.some(event => event.type === 'session/end-seed' && event.data?.inherited === true),
          'the real fork cut must contain the inherited seed marker').toBe(true)
        expect(parentResolution).toMatchObject({ kind: 'unknown', requestId: parentRequest.requestId, code: 'NATIVE_PROMPT_NOT_OBSERVED' })
        const child = ok(await client.openSession(childId), 'open request-resolution fork child')
        const childRequest = accepted(await child.prompt({ content: [{ type: 'text', text: 'native fork child request' }] }), 'fork child prompt')
        const childTerminal = await waitForPromptTerminal(scene, childId, childRequest.requestId, 'fork child prompt')
        const childResolution = resolved(await client.resolvePrompt(childId, childRequest.requestId, { maxMessages: 1, pageLimit: 500 }), 'resolve fork child prompt')
        expect(childResolution).toMatchObject({
          source: 'user-message',
          requestId: childRequest.requestId,
          messageId: childTerminal.messageId,
          turn: childTerminal.turn,
        })
        pass('fork-request-resolution', {
          sessionId,
          childId,
          parentRequest: parentRequest.requestId,
          parentResolution,
          inheritedParentCopy: true,
          inheritedSeed: true,
          childRequest: childRequest.requestId,
          childTerminal,
          childResolution,
        })
      } finally {
        await tui?.exitGracefully()
        await client?.close()
        await scene.stopHost(host)
      }
    }

    // 4. Real ACK loss in a fresh Node realm: official acceptance evidence reconciles the lost reply.
    {
      const host = await scene.startHost({ scenario: 'long-turn' })
      try {
        const workspacePath = join(scene.workDir, 'native-workspace-ack-loss')
        mkdirSync(workspacePath, { recursive: true, mode: 0o700 })
        const marker = `native-ack-loss-${Date.now()}`
        const script = `
          const originalFetch = globalThis.fetch
          let promptResponseSeen = false
          let ackBodyCancelled = false
          globalThis.fetch = async (input, init) => {
            const response = await originalFetch(input, init)
            if (!promptResponseSeen && typeof init?.body === 'string') {
              let method
              try { method = JSON.parse(init.body)?.method } catch {}
              if (method === 'session/prompt') {
                promptResponseSeen = true
                const body = response.body
                if (body !== null) {
                  const cancel = body.cancel.bind(body)
                  body.cancel = async reason => {
                    ackBodyCancelled = true
                    return await cancel(reason)
                  }
                }
              }
            }
            return response
          }
          try {
            const { attachNativeClient } = await import(process.env.NAF_ACK_NATIVE_ENTRY)
            const client = await attachNativeClient({
              dshAnchor: process.env.NAF_ACK_ANCHOR,
              profile: 'pi-tui',
              expectedScopeId: process.env.NAF_ACK_SCOPE,
              expectedInstanceId: process.env.NAF_ACK_INSTANCE,
            })
            const workspace = await client.createWorkspace(process.env.NAF_ACK_WORKSPACE)
            if (workspace.kind !== 'committed') throw new Error('ACK child workspace: ' + workspace.kind)
            const created = await client.createSession({ workspaceId: workspace.value.workspace.workspaceId, agentPreset: 'standard' })
            if (created.kind !== 'committed') throw new Error('ACK child create: ' + created.kind)
            const session = await client.openSession(created.value.sessionId)
            if (session.kind !== 'ok') throw new Error('ACK child open: ' + session.kind)
            const callbackIds = []
            const result = await session.value.prompt({
              content: [{ type: 'text', text: process.env.NAF_ACK_MARKER }],
              onRequestId: requestId => { callbackIds.push(requestId) },
            })
            process.send?.({ type: 'result', sessionId: created.value.sessionId, result, callbackIds, injectionProof: { promptResponseSeen, ackBodyCancelled } })
            await client.close()
            process.disconnect?.()
          } catch (error) {
            process.send?.({ type: 'error', message: error instanceof Error ? error.message : String(error) })
            process.exitCode = 1
            process.disconnect?.()
          }
        `
        const messages: Array<Record<string, any>> = []
        let stderr = ''
        const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
          env: {
            ...process.env,
            HOME: scene.installation.base.env.HOME,
            DSH_HOME: scene.installation.dshHome,
            SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
            SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK: '1',
            NAF_ACK_NATIVE_ENTRY: pathToFileURL(evidence.nativeEntry).href,
            NAF_ACK_ANCHOR: scene.installation.anchor,
            NAF_ACK_SCOPE: scene.scope.scopeId,
            NAF_ACK_INSTANCE: host.ready.localHost.instanceId,
            NAF_ACK_WORKSPACE: workspacePath,
            NAF_ACK_MARKER: marker,
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        })
        assert(child.stderr !== null)
        child.stderr.on('data', chunk => { stderr += String(chunk) })
        child.on('message', message => { messages.push(message as Record<string, any>) })
        const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
          const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
          child.on('exit', (code, signal) => {
            clearTimeout(timer)
            resolve({ code, signal })
          })
        })
        expect(exit, `ACK child exited abnormally: ${stderr}`).toEqual({ code: 0, signal: null })
        expect(messages.find(message => message.type === 'error'), stderr).toBeUndefined()
        const message = defined(messages.find(message => message.type === 'result'), 'ACK child result')
        const sessionId = String(message.sessionId)
        const result = message.result as NativePromptResult
        expect(message.injectionProof, 'the qualification transport must observe the real prompt response body cancellation').toEqual({
          promptResponseSeen: true,
          ackBodyCancelled: true,
        })
        const requestId = accepted(result, 'ACK-loss prompt reconciled by official acceptance evidence').requestId
        expect(message.callbackIds, 'the fresh realm callback observes the same official request id').toEqual([requestId])
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
          'ACK-loss held Turn')
        writeFileSync(host.holdReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const terminal = await waitForPromptTerminal(scene, sessionId, requestId, 'ACK-loss prompt')
        const matching = durableEvents(scene, sessionId).filter(event =>
          event.type === 'user/message' && event.data?.source?.rpcId === requestId)
        expect(matching).toHaveLength(1)
        expect(durableEvents(scene, sessionId).filter(event => event.type === 'turn/end')).toHaveLength(1)
        pass('ack-loss-accepted-reconciliation', { sessionId, marker, result, terminal, userMessageCount: matching.length, exit, injectionProof: message.injectionProof })
      } finally {
        await scene.stopHost(host)
      }
    }

    // A real official command entered its Host handler before Session close
    // cancelled the caller; a second invocation is cancelled by its caller
    // signal without closing the handle. Both must report unknown, never
    // not-dispatched, and the released handlers prove the Host kept working.
    {
      const host = await scene.startHost({ scenario: 'command-cancel', commandCancel: true })
      let client: NativeClient | undefined
      let barrierReleased = false
      // The fixture handlers wait for this file, not for the caller signal.
      // Every exit path must release started work before closing/stopping.
      const releaseBarrier = (): void => {
        if (barrierReleased) return
        const path = host.commandCancelReleasePath
        if (typeof path !== 'string' || path === '') return
        try {
          writeFileSync(path, 'release\n', { mode: 0o600, flag: 'wx' })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        barrierReleased = true
      }
      let primary: unknown
      try {
        client = await attach(scene, host)
        const { sessionId, session } = await createSession(scene, client, 'command-cancel')
        const first = session.command({ line: '/native-cancel' })
        const started = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'command-cancel-started' && event.sessionId === sessionId,
          'first official command handler started')
        const closing = session.close()
        const firstResult = await first
        expect(firstResult.kind, `handle close after dispatch must stay unknown: ${resultSummary(firstResult)}`).toBe('unknown')
        expect('commandId' in firstResult ? firstResult.commandId : undefined, 'a closed handle fabricates no command id').toBeUndefined()
        await closing
        expect(session.snapshot().kind).toBe('closed')

        const reopened = ok(await client.openSession(sessionId), 'second owned command handle')
        const abort = new AbortController()
        const second = reopened.command({ line: '/native-cancel', signal: abort.signal })
        const secondStarted = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'command-cancel-started' && event.sessionId === sessionId
            && event.commandId !== started.commandId,
          'second official command handler started')
        abort.abort(new Error('qualification: abort one dispatched command'))
        const secondResult = await second
        expect(secondResult.kind, `caller abort after dispatch must stay unknown: ${resultSummary(secondResult)}`).toBe('unknown')
        expect('commandId' in secondResult ? secondResult.commandId : undefined, 'a caller abort fabricates no command id').toBeUndefined()
        expect(reopened.snapshot().kind, 'a caller abort never closes the owned handle').toBe('ok')
        const renamed = await reopened.rename('native command cancel survivor')
        expect(renamed.kind, resultSummary(renamed)).toBe('committed')

        releaseBarrier()
        const [releasedFirst, releasedSecond] = await Promise.all([
          fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
            event => event.kind === 'command-cancel-released' && event.commandId === started.commandId,
            'first official command handler released'),
          fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
            event => event.kind === 'command-cancel-released' && event.commandId === secondStarted.commandId,
            'second official command handler released'),
        ])
        expect(releasedFirst.commandId).toBe(started.commandId)
        expect(releasedSecond.commandId).toBe(secondStarted.commandId)
        await reopened.close()
        pass('post-dispatch-cancel', {
          sessionId,
          first: { commandId: started.commandId, result: firstResult.kind },
          second: { commandId: secondStarted.commandId, result: secondResult.kind, handleSurvived: true },
          released: [releasedFirst.commandId, releasedSecond.commandId],
        })
      } catch (error) {
        primary = error
        throw error
      } finally {
        const cleanupErrors: unknown[] = []
        try { releaseBarrier() } catch (error) { cleanupErrors.push(error) }
        try { await client?.close() } catch (error) { cleanupErrors.push(error) }
        try { await scene.stopHost(host) } catch (error) { cleanupErrors.push(error) }
        if (cleanupErrors.length > 0) {
          if (primary !== undefined) {
            throw new AggregateError([primary, ...cleanupErrors], 'command-cancel qualification and cleanup both failed')
          }
          throw cleanupErrors[0]
        }
      }
    }

    // Held live Assistant work survives exact carrier loss, accepted receipt settlement and explicit fresh-root recovery.
    {
      const host = await scene.startHost({ scenario: 'long-turn' })
      const origin = defined(host.ready.localHost.origin, 'Native held-live Host origin')
      let client: NativeClient | undefined
      let mux: NativeMuxControl | undefined
      const originalFetch = globalThis.fetch
      let promptResponseArrived = false
      let promptResponseHeld = false
      let releasePromptResponse!: () => void
      const heldPromptResponse = new Promise<void>(resolve => {
        releasePromptResponse = () => resolve()
      })
      globalThis.fetch = async (input, init) => {
        const response = await originalFetch(input, init)
        if (!promptResponseHeld && typeof init?.body === 'string') {
          let method: unknown
          try { method = JSON.parse(init.body)?.method } catch { method = undefined }
          if (method === 'session/prompt') {
            promptResponseHeld = true
            promptResponseArrived = true
            await heldPromptResponse
          }
        }
        return response
      }
      try {
        mux = await installNativeMuxControl(nativeEntry, origin, { observeEndpoints: ['session/follow'] })
        client = await attach(scene, host)
        const created = await createSession(scene, client, 'held-live-recovery')
        const sibling = ok(await client.openSession(created.sessionId), 'held-live sibling open')
        const views: Array<NativeResultLike<NativeSessionView>> = []
        const off = created.session.subscribe(result => { views.push(result) })
        const subagentViews: Array<NativeResultLike<NativeSubagentSnapshot>> = []
        const offSubagents = created.session.observeSubagents(result => { subagentViews.push(result) })
        defined(await waitFor('held-live initial subagent observation', () => subagentViews.at(-1),
          result => result?.kind === 'ok'), 'held-live initial subagent observation')
        committed(await created.session.rename('Native held live recovery title'), 'held-live rename')
        const marker = `native-held-live-${Date.now()}`
        const pendingPrompt = created.session.prompt({ content: [{ type: 'text', text: marker }] })
        await waitFor('real prompt response reached the held receipt barrier', () => promptResponseArrived,
          value => value, 20_000)
        const user = await scene.waitForSessionEvent(created.sessionId, 0,
          event => event.type === 'user/message' && eventText(event) === marker,
          'held-live durable request')
        const held = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'long-turn-held' && event.sessionId === created.sessionId,
          'held-live producer')
        const turnStart = nearestTurnStart(durableEvents(scene, created.sessionId), user)
        const turn = Number(turnStart.data?.turn)
        const stepStart = durableEvents(scene, created.sessionId).find(event =>
          event.type === 'step/start' && Number(event.data?.turn) === turn && seqOf(event) > seqOf(turnStart))
        const step = Number(defined(stepStart, 'held-live durable step/start').data?.step)
        const live = defined(await waitFor('held-live public transient', () => views.at(-1),
          result => result?.kind === 'ok'
            && result.value.snapshot.running === true
            && result.value.snapshot.projections.state === 'current'
            && result.value.snapshot.projections.title === 'Native held live recovery title'
            && result.value.window.entries.some(entry => entry.type === 'transient'
              && entry.event.data.turn === turn && entry.event.data.step === step
              && JSON.stringify(entry.event.data.chunk).includes('long-turn started'))), 'held-live public transient')
        assert(live.kind === 'ok')
        const liveEntry = live.value.window.entries.find(entry => entry.type === 'transient'
          && entry.event.data.turn === turn && entry.event.data.step === step
          && JSON.stringify(entry.event.data.chunk).includes('long-turn started'))
        if (liveEntry?.type !== 'transient') throw new Error('held-live transient entry disappeared')
        const attemptId = liveEntry.event.data.attemptId
        const oldFollow = defined(await waitFor('held-live exact follow opening', () => mux?.rows().find(row =>
          row.value.type === 'snapshot' && row.value.header?.id === created.sessionId
          && mux!.opens().some(open => open.socket === row.socket && open.streamId === row.streamId && open.endpoint === 'session/follow')),
        row => row !== undefined), 'held-live exact follow opening')
        const beforeLoss = ok(client.status(), 'held-live status before loss')
        expect(beforeLoss.sessionAccess).toBe('current')
        const viewBoundary = views.length
        const subagentBoundary = subagentViews.length
        const oldSocket = defined(mux.terminate(oldFollow.socket), 'held-live exact follow socket')
        expect(oldSocket).toBe(oldFollow.socket)
        const staleView = defined(await waitFor('held-live Session observer stale', () => views.at(-1),
          result => result?.kind === 'stale'), 'held-live Session observer stale')
        expect(staleView.kind).toBe('stale')
        const staleSubagents = defined(await waitFor('held-live Subagent observer stale', () => subagentViews.at(-1),
          result => result?.kind === 'stale'), 'held-live Subagent observer stale')
        expect(staleSubagents.kind).toBe('stale')
        expect(views.slice(viewBoundary), 'held-live old observer must stay terminal through replacement').toEqual([
          expect.objectContaining({ kind: 'stale', code: 'NATIVE_GENERATION_STALE' }),
        ])
        expect(subagentViews.slice(subagentBoundary), 'held-live old Subagent observer must stay terminal through replacement').toEqual([
          expect.objectContaining({ kind: 'stale', code: 'NATIVE_GENERATION_STALE' }),
        ])
        const replacement = defined(await waitFor('held-live replacement public generation', () => client?.status(),
          result => result?.kind === 'ok' && result.value.transport === 'connected'
            && result.value.generationId !== beforeLoss.generationId), 'held-live replacement public generation')
        assert(replacement.kind === 'ok')
        expect(replacement.value.sessionAccess).toBe('expired')
        const replacementRoster = ok(await client.listSessions(), 'held-live replacement raw roster')
        expect(replacementRoster.some(row => row.sessionId === created.sessionId)).toBe(true)
        await new Promise<void>(resolve => { queueMicrotask(resolve) })
        expect(views.slice(viewBoundary)).toHaveLength(1)
        expect(subagentViews.slice(subagentBoundary)).toHaveLength(1)
        releasePromptResponse()
        const promptResult = await settleWithin(pendingPrompt, 'held prompt receipt settlement', 30_000)
        const prompt = accepted(promptResult, 'held prompt accepted receipt after aggregate stale')
        expect(durableEvents(scene, created.sessionId).filter(event =>
          event.type === 'user/message' && event.data?.source?.rpcId === prompt.requestId)).toHaveLength(1)
        await settleWithin(client.close(), 'held-live old Client close')
        const closedStatus = ok(client.status(), 'held-live old Client closed status')
        expect(closedStatus.transport).toBe('closed')
        expect(closedStatus.sessionAccess).toBe('closed')
        expect(closedStatus.pendingInteractions).toBe(0)
        expect(closedStatus.generationId).toBeUndefined()
        client = undefined
        expect(created.session.snapshot().kind).toBe('closed')
        expect(sibling.snapshot().kind).toBe('closed')
        const hostAfterLoss = await scene.hostStatus(host)
        expect(hostAfterLoss.localHost.instanceId).toBe(host.ready.localHost.instanceId)
        expect(hostAfterLoss.localHost.hostPid).toBe(host.ready.localHost.hostPid)
        if (process.platform === 'darwin') {
          expect(hostAfterLoss.localHost.hostKernelIdentity).toEqual(host.ready.localHost.hostKernelIdentity)
        } else {
          expect(hostAfterLoss.localHost.hostStarttime).toBe(host.ready.localHost.hostStarttime)
        }

        const followOpensBeforeFresh = mux!.opens().filter(open => open.endpoint === 'session/follow').length
        client = await attach(scene, host)
        const freshRootStatus = ok(client.status(), 'held-live fresh root status')
        expect(freshRootStatus.sessionAccess).toBe('current')
        expect(freshRootStatus.identity.instanceId).toBe(host.ready.localHost.instanceId)
        const reopened = ok(await client.openSession(created.sessionId), 'held-live fresh root open')
        const freshViews: Array<NativeResultLike<NativeSessionView>> = []
        const offFresh = reopened.subscribe(result => { freshViews.push(result) })
        const freshFollow = defined(await waitFor('held-live fresh follow opening', () => {
          const freshOpens = mux?.opens().filter(open => open.endpoint === 'session/follow').slice(followOpensBeforeFresh) ?? []
          return mux?.rows().find(row => row.value.type === 'snapshot' && row.value.header?.id === created.sessionId
            && freshOpens.some(open => open.socket === row.socket && open.streamId === row.streamId))
        }, row => row !== undefined), 'held-live fresh follow opening')
        const fresh = defined(await waitFor('held-live fresh current cut', () => freshViews.at(-1),
          result => result?.kind === 'ok'
            && result.value.snapshot.running === true
            && result.value.snapshot.projections.state === 'current'
            && result.value.snapshot.projections.title === 'Native held live recovery title'
            && result.value.window.entries.some(entry => entry.type === 'event'
              && entry.event.type === 'user/message'
              && (entry.event.data as { source?: { rpcId?: string } }).source?.rpcId === prompt.requestId)
            && result.value.window.entries.some(entry => entry.type === 'transient'
              && entry.event.data.attemptId === attemptId
              && entry.event.data.turn === turn && entry.event.data.step === step
              && JSON.stringify(entry.event.data.chunk).includes('long-turn started'))), 'held-live fresh current cut')
        assert(fresh.kind === 'ok')
        const history = ok(await reopened.history({ maxMessages: 20 }), 'held-live fresh history')
        expect(history.records.some(entry => entry.type === 'event' && entry.event.type === 'user/message'
          && (entry.event.data as { source?: { rpcId?: string } }).source?.rpcId === prompt.requestId)).toBe(true)
        expect(existsSync(host.holdReleasePath!)).toBe(false)
        writeFileSync(host.holdReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const terminal = await waitForPromptTerminal(scene, created.sessionId, prompt.requestId, 'held-live recovered prompt')
        defined(await waitFor('held-live fresh observer settlement', () => freshViews.at(-1),
          result => result?.kind === 'ok' && result.value.snapshot.running === false
            && result.value.window.entries.some(entry => entry.type === 'event' && entry.event.type === 'assistant/message')),
        'held-live fresh observer settlement')
        const followup = accepted(await reopened.prompt({ content: [{ type: 'text', text: 'native held-live followup' }] }), 'held-live followup')
        await waitForPromptTerminal(scene, created.sessionId, followup.requestId, 'held-live followup')
        expect(durableEvents(scene, created.sessionId).filter(event =>
          event.type === 'user/message' && event.data?.source?.rpcId === prompt.requestId)).toHaveLength(1)
        offFresh()
        offSubagents()
        off()
        pass('held-live-explicit-fresh-root', {
          sessionId: created.sessionId,
          requestId: prompt.requestId,
          attemptId,
          turn,
          step,
          oldFollowStreamId: oldFollow.streamId,
          freshFollowStreamId: freshFollow.streamId,
          beforeLossGenerationId: beforeLoss.generationId,
          replacementGenerationId: replacement.value.generationId,
          oldCloseStatus: closedStatus,
          followOpensBeforeFresh,
          terminal,
          sameHostBirth: true,
        })
      } finally {
        globalThis.fetch = originalFetch
        releasePromptResponse()
        try {
          await client?.close()
        } finally {
          try {
            mux?.releaseHeld()
            mux?.dispose()
          } finally {
            await scene.stopHost(host)
          }
        }
      }
    }

    // 5. Root Job resources: whole-set visibility, non-consuming follow, real
    // release, generation replacement, stop admission and root close with an
    // abandoned consumer. All steps share ONE real Host/job lifecycle.
    {
      const host = await scene.startHost({ scenario: 'job' })
      let client: NativeClient | undefined
      let reconnect: NativeClient | undefined
      let mux: NativeMuxControl | undefined
      let offSecond: (() => void) | undefined
      let offB: (() => void) | undefined
      let offTerminal: (() => void) | undefined
      let offRe: (() => void) | undefined
      const released = () => {
        if (!existsSync(join(host.jobWorkRoot!, 'job.release'))) {
          writeFileSync(join(host.jobWorkRoot!, 'job.release'), 'release\n', { mode: 0o600, flag: 'wx' })
        }
      }
      try {
        mux = await installNativeMuxControl(nativeEntry, host.ready.localHost.origin!, {
          observeEndpoints: ['job/list', 'job/follow'],
        })
        client = await attach(scene, host)
        const A = await createSession(scene, client, 'jobs')
        const B = await createSession(scene, client, 'jobs-b')
        const sessionId = A.sessionId
        const rowsA: Array<NativeResultLike<readonly NativeJob[]>> = []
        const releasedRows: Array<NativeResultLike<readonly NativeJob[]>> = []
        const rowsB: Array<NativeResultLike<readonly NativeJob[]>> = []

        const followNextFrame = async (
          iterator: AsyncIterator<NativeCancellableReadResult<NativeJobFollowFrame>>,
          label: string,
        ): Promise<NativeJobFollowFrame> => {
          const result = await settleWithin(iterator.next(), label, 30_000)
          expect(result.done, label).toBe(false)
          assert(!result.done)
          return ok(result.value, label)
        }
        const rosterRows = (result: NativeResultLike<readonly NativeJob[]> | undefined, label: string): readonly NativeJob[] => {
          assert(result !== undefined, label)
          return ok(result, label)
        }
        const openOf = (endpoint: string, socket?: NativeMuxSocket): { readonly socket: NativeMuxSocket; readonly streamId: string; readonly endpoint: string } =>
          defined(mux!.opens().find(open => open.endpoint === endpoint && (socket === undefined || open.socket === socket)), `${endpoint} open`)
        const waitCancel = async (endpoint: string, streamId: string, label: string): Promise<void> => {
          await waitFor(label, () => mux!.cancels().some(cancel => cancel.endpoint === endpoint && cancel.streamId === streamId),
            value => value === true, 20_000)
        }

        // J1: root roster whole-set visibility and independent observers.
        const offFirst = client.observeJobs(sessionId, result => { releasedRows.push(result) })
        await waitFor('first root Job roster rows', () => releasedRows.at(-1), result => result?.kind === 'ok')
        const firstRosterOpen = openOf('job/list')
        offSecond = client.observeJobs(sessionId, result => { rowsA.push(result) })
        await waitFor('second root Job roster rows', () => rowsA.at(-1), result => result?.kind === 'ok')
        const secondRosterOpen = defined(mux.opens().find(open => open.endpoint === 'job/list' && open.streamId !== firstRosterOpen.streamId),
          'second root Job roster open')
        const releasedBeforeOff = releasedRows.length
        offFirst()
        await waitCancel('job/list', firstRosterOpen.streamId, 'first roster off cancels its exact stream')

        const prompt = accepted(await A.session.prompt({ content: [{ type: 'text', text: 'native-resource-job-start' }] }), 'job prompt')
        const user = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'user/message' && event.data?.source?.rpcId === prompt.requestId,
          'job prompt durable user/message')
        const registered = await fixtureHelpers.waitForC1WorkEvent(host.jobWorkRoot!,
          event => event.kind === 'job-event' && event.event === 'registered' && event.owner === sessionId
            && typeof event.label === 'string' && event.label.includes('native-job-prefix-多字节'),
          'Job registered')
        expect(registered.owner).toBe(sessionId)
        expect(registered.status).toBe('running')
        const jobId = String(registered.jobId)
        const running = defined(await waitFor('Native running Job row', () => rowsA.at(-1),
          result => result?.kind === 'ok' && result.value.some(job => job.id === jobId && job.status === 'running')),
        'Native running Job row')
        const job = rosterRows(running, 'Native running Job row').find(item => item.id === jobId)!
        const toolCall = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'bash',
          'job bash tool/call')

        offB = client.observeJobs(B.sessionId, result => { rowsB.push(result) })
        const promptB = accepted(await B.session.prompt({ content: [{ type: 'text', text: 'c1-job-start' }] }), 'job prompt B')
        await scene.waitForSessionEvent(B.sessionId, 0,
          event => event.type === 'user/message' && event.data?.source?.rpcId === promptB.requestId,
          'job prompt B durable user/message')
        const registeredB = await fixtureHelpers.waitForC1WorkEvent(host.jobWorkRoot!,
          event => event.kind === 'job-event' && event.event === 'registered' && event.owner === B.sessionId,
          'Job registered on Session B')
        const jobBId = String(registeredB.jobId)
        const runningB = defined(await waitFor('Native running Job row on Session B', () => rowsB.at(-1),
          result => result?.kind === 'ok' && result.value.some(item => item.id === jobBId && item.status === 'running')),
        'Native running Job row on Session B')
        const jobB = rosterRows(runningB, 'Native running Job row on Session B')
          .find(item => item.id === jobBId)!
        expect(jobB.id).not.toBe(job.id)

        const unownedRegistered = await fixtureHelpers.waitForC1WorkEvent(host.jobWorkRoot!,
          event => event.kind === 'job-event' && event.event === 'registered' && event.label === 'Native resource unowned',
          'unowned Job registered')
        expect(unownedRegistered.owner).toBeUndefined()
        const unownedId = String(unownedRegistered.jobId)
        await waitFor('unowned Job visible in A roster', () => rowsA.at(-1),
          result => result?.kind === 'ok' && result.value.some(item => item.id === unownedId && item.status === 'running'))
        await waitFor('unowned Job visible in B roster', () => rowsB.at(-1),
          result => result?.kind === 'ok' && result.value.some(item => item.id === unownedId && item.status === 'running'))
        const visibilityB = defined(await waitFor('B roster after A and unowned are visible', () => rowsB.at(-1),
          result => result?.kind === 'ok'
            && result.value.some(item => item.id === jobB.id && item.status === 'running')
            && result.value.some(item => item.id === unownedId && item.status === 'running')
            && !result.value.some(item => item.id === job.id)), 'B roster after A exists')
        expect(rosterRows(rowsA.at(-1), 'A roster visibility').some(item => item.id === jobB.id)).toBe(false)
        expect(rosterRows(visibilityB, 'B roster visibility').some(item => item.id === job.id)).toBe(false)
        expect(releasedRows.length, 'the released first observer must not receive later rows').toBe(releasedBeforeOff)
        expect(fixtureHelpers.readC1WorkEvents(host.jobWorkRoot!).filter(event =>
          event.kind === 'job-event' && event.event === 'registered' && event.label === 'Native resource unowned'),
        'the unowned producer starts exactly once').toHaveLength(1)
        {
          const unownedOpensBefore = mux.opens().filter(open => open.endpoint === 'job/follow').length
          const unownedFollow = client.followJob(sessionId, unownedId)[Symbol.asyncIterator]()
          const unownedOpened = await followNextFrame(unownedFollow, 'unowned Job follow opened')
          expect(unownedOpened.type).toBe('opened')
          assert(unownedOpened.type === 'opened')
          expect(unownedOpened.job.id).toBe(unownedId)
          expect(unownedOpened.job.status).toBe('running')
          expect(mux.opens().filter(open => open.endpoint === 'job/follow').length).toBe(unownedOpensBefore + 1)
          let unownedText = ''
          while (!unownedText.includes('native-unowned-output')) {
            const frame = await followNextFrame(unownedFollow, 'unowned Job output')
            expect(frame.type).toBe('output')
            assert(frame.type === 'output')
            unownedText += frame.chunks.map(chunk => chunk.text).join('')
          }
          expect(unownedText).toContain('native-unowned-output')
          await unownedFollow.return?.()
        }

        // J2: lazy single-generation follow, absolute byte offsets, and the
        // real model cursor staying untouched.
        const follow = client.followJob(sessionId, job.id)
        const followOpensBeforeNext = mux.opens().filter(open => open.endpoint === 'job/follow').length
        const followIterator = follow[Symbol.asyncIterator]()
        expect(mux.opens().filter(open => open.endpoint === 'job/follow').length,
          'followJob and asyncIterator must not open a wire stream').toBe(followOpensBeforeNext)
        const opened = await followNextFrame(followIterator, 'job follow opened')
        expect(opened.type).toBe('opened')
        assert(opened.type === 'opened')
        expect(opened.job.id).toBe(job.id)
        expect(opened.from).toBe(0)
        expect(mux.opens().filter(open => open.endpoint === 'job/follow').length).toBe(followOpensBeforeNext + 1)

        const prefix = 'native-job-prefix-多字节\n'
        const prefixBytes = Buffer.byteLength(prefix, 'utf8')
        let outputText = ''
        let outputBytes = 0
        let nextOffset = opened.from
        while (outputBytes < prefixBytes) {
          const frame = await followNextFrame(followIterator, 'job follow prefix output')
          expect(frame.type).toBe('output')
          assert(frame.type === 'output')
          for (const chunk of frame.chunks) {
            expect(chunk.at, 'official chunk absolute byte offset').toBe(outputBytes)
            expect(chunk.channel).toBe('stdout')
            expect(chunk.gapBefore).toBeUndefined()
            outputText += chunk.text
            outputBytes += Buffer.byteLength(chunk.text, 'utf8')
          }
          nextOffset = frame.next
          expect(nextOffset).toBe(outputBytes)
          expect(frame.lossy).toBeUndefined()
        }
        expect(outputText).toBe(prefix)
        expect(nextOffset).toBe(prefixBytes)

        const outputPrompt = accepted(await A.session.prompt({ content: [{ type: 'text', text: `native-resource-job-output ${job.id}` }] }),
          'job_output prompt')
        const outputCall = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'job_output',
          'job_output tool/call')
        const outputResult = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === outputCall.data?.callId,
          'job_output tool/result')
        expect(outputResult.data?.message?.isError, JSON.stringify(outputResult.data?.message)).not.toBe(true)
        expect(eventText(outputResult)).toContain(prefix)
        expect(rosterRows(rowsA.at(-1), 'Job still running after job_output').some(item => item.id === job.id && item.status === 'running')).toBe(true)
        await waitForPromptTerminal(scene, sessionId, outputPrompt.requestId, 'job_output prompt')

        const followOpensBeforeFrom = mux.opens().filter(open => open.endpoint === 'job/follow').length
        const fromIterator = client.followJob(sessionId, job.id, { from: nextOffset })[Symbol.asyncIterator]()
        const fromOpened = await followNextFrame(fromIterator, 'job follow explicit from')
        expect(fromOpened.type).toBe('opened')
        assert(fromOpened.type === 'opened')
        expect(fromOpened.from).toBe(nextOffset)
        const fromOpen = defined(mux.opens().filter(open => open.endpoint === 'job/follow').at(followOpensBeforeFrom),
          'explicit-from follow open')
        await fromIterator.return?.()
        await waitCancel('job/follow', fromOpen.streamId, 'explicit-from follow return cancels its stream')

        const foreignIterator = client.followJob(sessionId, jobB.id)[Symbol.asyncIterator]()
        const foreignFirst = await settleWithin(foreignIterator.next(), 'foreign job follow', 30_000)
        expect(foreignFirst.done, 'foreign follow must return a failure frame').toBe(false)
        assert(!foreignFirst.done)
        expect(foreignFirst.value.kind, JSON.stringify(foreignFirst.value)).not.toBe('ok')
        const foreignDone = await foreignIterator.next()
        expect(foreignDone.done).toBe(true)

        // J3: explicit return and caller abort release the exact stream; a
        // paused or aborted observation never kills the real Job.
        const originalFetch = globalThis.fetch
        let killDispatches = 0
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) === 'job/kill') killDispatches += 1
          return await originalFetch(input, init)
        }
        try {
          // A real pending pull on an opened held Job: return() must cancel the
          // exact stream and suppress the outstanding frame without waiting for
          // the consumer to observe a delivery.
          const opensBeforeReturn = mux.opens().filter(open => open.endpoint === 'job/follow').length
          const returned = client.followJob(sessionId, job.id, { from: nextOffset })[Symbol.asyncIterator]()
          const returnedOpened = await followNextFrame(returned, 'pending-pull follow opened')
          expect(returnedOpened.type).toBe('opened')
          assert(returnedOpened.type === 'opened')
          expect(returnedOpened.from).toBe(nextOffset)
          const returnedOpen = defined(mux.opens().filter(open => open.endpoint === 'job/follow').at(opensBeforeReturn),
            'pending-pull follow open')
          const pendingFrame = returned.next()
          const returnedClose = returned.return?.()
          const suppressed = await settleWithin(pendingFrame, 'returned pending pull settlement', 30_000)
          expect(suppressed.done, 'explicit return must suppress the pending frame').toBe(true)
          await returnedClose
          await waitCancel('job/follow', returnedOpen.streamId, 'pending-pull return cancels its exact stream')
          expect(rosterRows(rowsA.at(-1), 'Job still running after pending-pull return').some(item => item.id === job.id && item.status === 'running')).toBe(true)
          expect(rosterRows(rowsB.at(-1), 'sibling B Job still running after pending-pull return').some(item => item.id === jobB.id && item.status === 'running')).toBe(true)

          const abort = new AbortController()
          const opensBeforeAbort = mux.opens().filter(open => open.endpoint === 'job/follow').length
          const aborted = client.followJob(sessionId, job.id, { signal: abort.signal })[Symbol.asyncIterator]()
          const abortedOpened = await followNextFrame(aborted, 'aborted follow opened')
          expect(abortedOpened.type).toBe('opened')
          const abortedOpen = defined(mux.opens().filter(open => open.endpoint === 'job/follow').at(opensBeforeAbort),
            'aborted follow open')
          abort.abort(new Error('qualification: caller aborted job follow'))
          // Observe the real stream cancel before asking the iterator for its
          // typed settlement; a later next must not be what triggers release.
          await waitCancel('job/follow', abortedOpen.streamId, 'caller abort cancels its stream before next')
          const abortFailure = await settleWithin(aborted.next(), 'aborted follow settlement', 30_000)
          expect(abortFailure.done).toBe(false)
          assert(!abortFailure.done)
          expect(abortFailure.value).toMatchObject({ kind: 'unavailable', code: 'NATIVE_READ_CANCELLED' })
          const abortDone = await aborted.next()
          expect(abortDone.done).toBe(true)
          expect(killDispatches, 'observation release never dispatches a Job kill').toBe(0)
          expect(rosterRows(rowsA.at(-1), 'Job still running after follow releases').some(item => item.id === job.id && item.status === 'running')).toBe(true)
        } finally {
          globalThis.fetch = originalFetch
        }

        // J4: the paused follow retires with its physical generation; the
        // ordinary root roster recovers and an explicit offset resumes.
        const beforeLoss = ok(client.status(), 'status before exact Job mux loss')
        const rowsBeforeLoss = rowsA.length
        const followOpensBeforeLoss = mux.opens().filter(open => open.endpoint === 'job/follow').length
        const releasedBeforeLoss = releasedRows.length
        const oldSocket = defined(mux.terminate(), 'exact Native Job mux socket')
        await waitFor('public Job Connection generation replaced', () => client?.status(),
          result => result?.kind === 'ok' && result.value.transport === 'connected'
            && result.value.generationId !== beforeLoss.generationId)
        expect(A.session.snapshot().kind, 'the old owned handle is stale after the physical loss').toBe('stale')
        const staleFollow = await settleWithin(followIterator.next(), 'paused follow generation loss', 30_000)
        expect(staleFollow.done).toBe(false)
        assert(!staleFollow.done)
        expect(staleFollow.value.kind).toBe('stale')
        const followAfterStale = await followIterator.next()
        expect(followAfterStale.done).toBe(true)
        const isCurrentRecovery = (result: NativeResultLike<readonly NativeJob[]>): boolean =>
          result.kind === 'ok'
          && result.value.some(item => item.id === job.id && item.status === 'running')
          && result.value.some(item => item.id === unownedId && item.status === 'running')
          && !result.value.some(item => item.id === jobB.id)
        const postLossRows = await waitFor('same Job observer stale then current replacement rows',
          () => rowsA.slice(rowsBeforeLoss),
          entries => {
            const staleIndex = entries.findIndex(result => result.kind === 'stale')
            return staleIndex >= 0 && entries.slice(staleIndex + 1).some(isCurrentRecovery)
          })
        const staleIndex = postLossRows.findIndex(result => result.kind === 'stale')
        const sameObserverRecovery = defined(
          postLossRows.slice(staleIndex + 1).find(isCurrentRecovery),
          'same Job observer current recovery after stale',
        )
        const recoveredFrame = defined(
          await waitFor(
            'actual replacement job/list rows frame',
            () => mux?.rows().find(frame => frame.socket !== oldSocket && frame.value.type === 'rows'
              && frame.value.jobs.some((item: Record<string, any>) => item.id === job.id && item.status === 'running')),
            frame => frame !== undefined,
          ),
          'replacement job/list rows frame',
        )
        expect(mux.opens().some(open => open.socket === recoveredFrame.socket
          && open.streamId === recoveredFrame.streamId && open.endpoint === 'job/list')).toBe(true)
        expect(rosterRows(sameObserverRecovery, 'ordinary roster recovery').some(item => item.id === job.id)).toBe(true)
        expect(rosterRows(sameObserverRecovery, 'ordinary roster recovery keeps unowned').some(item => item.id === unownedId)).toBe(true)
        expect(rosterRows(sameObserverRecovery, 'A roster excludes the owned B Job while B exists').some(item => item.id === jobB.id)).toBe(false)
        expect(rosterRows(rowsB.at(-1), 'B roster keeps its owned Job after A loss').some(item => item.id === jobB.id && item.status === 'running')).toBe(true)
        expect(releasedRows.length, 'the released first observer stays silent across loss').toBe(releasedBeforeLoss)
        expect(existsSync(join(host.jobWorkRoot!, 'job.release')), 'the held Job is not released by the loss').toBe(false)
        const hostAfterJobLoss = await scene.hostStatus(host)
        expect(hostAfterJobLoss.localHost.instanceId).toBe(host.ready.localHost.instanceId)
        expect(hostAfterJobLoss.localHost.hostPid).toBe(host.ready.localHost.hostPid)
        let sameHostBirth: boolean
        if (process.platform === 'darwin') {
          const initialBirth = defined(host.ready.localHost.hostKernelIdentity, 'initial Host kernel birth')
          const afterBirth = defined(hostAfterJobLoss.localHost.hostKernelIdentity, 'replacement-checked Host kernel birth')
          sameHostBirth = JSON.stringify(afterBirth) === JSON.stringify(initialBirth)
          expect(afterBirth).toEqual(initialBirth)
        } else {
          const initialBirth = defined(host.ready.localHost.hostStarttime, 'initial Host starttime')
          const afterBirth = defined(hostAfterJobLoss.localHost.hostStarttime, 'replacement-checked Host starttime')
          sameHostBirth = afterBirth === initialBirth
          expect(afterBirth).toBe(initialBirth)
        }
        expect(mux.opens().filter(open => open.endpoint === 'job/follow').length,
          'no implicit follow reopen before the explicit caller resume').toBe(followOpensBeforeLoss)

        const followOpensBeforeResume = mux.opens().filter(open => open.endpoint === 'job/follow').length
        const resumed = client.followJob(sessionId, job.id, { from: nextOffset })[Symbol.asyncIterator]()
        const resumedOpened = await followNextFrame(resumed, 'resumed follow opened')
        expect(resumedOpened.type).toBe('opened')
        assert(resumedOpened.type === 'opened')
        expect(resumedOpened.from).toBe(nextOffset)
        const resumedOpen = defined(mux.opens().filter(open => open.endpoint === 'job/follow').at(followOpensBeforeResume),
          'resumed follow open')
        expect(rosterRows(rowsA.at(-1), 'Job still running after explicit resume').some(item => item.id === job.id && item.status === 'running')).toBe(true)

        // J5: stop admission is per-session. The foreign stop dispatches once
        // and is rejected by the official owner authority; one real kill
        // settles the owning Session's Job independently of its ACK, and a
        // second stop reports already-finished. A real B-root follow consumes
        // the terminal killed status and EOF alongside the roster/registry.
        const foreignStop = await client.stopJob(sessionId, jobB.id)
        expect(foreignStop, JSON.stringify(foreignStop)).toMatchObject({ kind: 'rejected', code: 'job/not-found' })
        expect(rosterRows(rowsB.at(-1), 'foreign stop leaves B Job running').some(item => item.id === jobB.id && item.status === 'running')).toBe(true)
        const bFollowOpensBefore = mux.opens().filter(open => open.endpoint === 'job/follow').length
        const bFollow = client.followJob(B.sessionId, jobB.id)[Symbol.asyncIterator]()
        const bOpened = await followNextFrame(bFollow, 'B Job follow opened')
        expect(bOpened.type).toBe('opened')
        assert(bOpened.type === 'opened')
        expect(bOpened.job.id).toBe(jobB.id)
        expect(bOpened.job.status).toBe('running')
        const bFollowOpen = defined(mux.opens().filter(open => open.endpoint === 'job/follow').at(bFollowOpensBefore),
          'B Job follow open')
        expect(bFollowOpen.endpoint).toBe('job/follow')
        const stopped = await client.stopJob(B.sessionId, jobB.id)
        expect(stopped, JSON.stringify(stopped)).toMatchObject({ kind: 'accepted', value: { outcome: 'requested' } })
        let bStatus: Extract<NativeJobFollowFrame, { readonly type: 'status' }> | undefined
        for (;;) {
          const frame = await followNextFrame(bFollow, 'B Job terminal follow frame')
          if (frame.type === 'output') continue
          expect(frame.type).toBe('status')
          assert(frame.type === 'status')
          bStatus = frame
          break
        }
        expect(bStatus.job.id).toBe(jobB.id)
        expect(bStatus.job.status).toBe('killed')
        const bFollowDone = await bFollow.next()
        expect(bFollowDone.done).toBe(true)
        const killedRow = defined(await waitFor('B Job killed row', () => rowsB.at(-1),
          result => result?.kind === 'ok' && result.value.some(item => item.id === jobB.id && item.status === 'killed')),
        'B Job killed row')
        assert(killedRow.kind === 'ok')
        const settledB = await fixtureHelpers.waitForC1WorkEvent(host.jobWorkRoot!,
          event => event.kind === 'job-event' && event.event === 'settled' && event.jobId === jobB.id,
          'B Job settled')
        expect(settledB.status).toBe('killed')
        expect(rosterRows(rowsA.at(-1), 'A Job continues after B stop').some(item => item.id === job.id && item.status === 'running')).toBe(true)
        const already = await client.stopJob(B.sessionId, jobB.id)
        expect(already, JSON.stringify(already)).toMatchObject({ kind: 'accepted', value: { outcome: 'already-finished' } })

        // J4b: one non-carrier terminal roster error retires only that observer;
        // the root generation and sibling observers stay live. The following
        // real unowned stop is the roster change that triggers the armed error.
        const terminalRows: Array<NativeResultLike<readonly NativeJob[]>> = []
        const opensBeforeTerminal = new Set(mux.opens()
          .filter(open => open.endpoint === 'job/list').map(open => open.streamId))
        offTerminal = client.observeJobs(sessionId, result => { terminalRows.push(result) })
        await waitFor('terminal control initial roster', () => terminalRows.at(-1), result => result?.kind === 'ok')
        const terminalOpen = defined(mux.opens().find(open =>
          open.endpoint === 'job/list' && !opensBeforeTerminal.has(open.streamId)), 'terminal roster open')
        const generationBeforeTerminal = ok(client.status(), 'status before terminal roster error').generationId
        const jobListOpensBeforeTerminal = mux.opens().filter(open => open.endpoint === 'job/list').length
        mux.replaceNextItem(terminalOpen.socket, terminalOpen.streamId, {
          type: 'error',
          streamId: terminalOpen.streamId,
          error: { code: 'job/unavailable', message: 'qualification: terminal roster error', details: {} },
        })

        const originalKillFetch = globalThis.fetch
        let lostKillDispatches = 0
        let lostKillReceipt: { readonly outcome?: string } | undefined
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) !== 'job/kill') return await originalKillFetch(input, init)
          lostKillDispatches += 1
          const response = await originalKillFetch(input, init)
          const payload = await response.clone().json() as Record<string, any>
          lostKillReceipt = payload.result?.value ?? payload.value
          throw new Error('qualification: lost Job kill acknowledgement')
        }
        try {
          const lost = await client.stopJob(B.sessionId, unownedId)
          expect(lost.kind, JSON.stringify(lost)).toBe('unknown')
          expect(lostKillDispatches, 'one lost Job kill dispatch').toBe(1)
        } finally {
          globalThis.fetch = originalKillFetch
        }
        expect(lostKillReceipt, 'the real Host kill receipt preceded the lost local delivery').toMatchObject({ outcome: 'requested' })
        const settledUnowned = await fixtureHelpers.waitForC1WorkEvent(host.jobWorkRoot!,
          event => event.kind === 'job-event' && event.event === 'settled' && event.jobId === unownedId,
          'unowned Job settled by the lost-ACK stop')
        expect(settledUnowned.status).toBe('killed')
        expect(rosterRows(rowsA.at(-1), 'A Job unaffected by unowned stop').some(item => item.id === job.id && item.status === 'running')).toBe(true)
        const terminalFailure = defined(await waitFor('terminal roster failure', () => terminalRows.at(-1),
          result => result !== undefined && result.kind !== 'ok'), 'terminal roster failure')
        expect(terminalFailure.kind).toBe('unavailable')
        expect(mux.replacedFrames().some(frame => frame.streamId === terminalOpen.streamId)).toBe(true)
        expect(rosterRows(rowsA.at(-1), 'sibling roster after terminal error')
          .some(item => item.id === job.id && item.status === 'running')).toBe(true)
        expect(ok(client.status(), 'root status after terminal roster error').generationId).toBe(generationBeforeTerminal)
        expect(mux.opens().filter(open => open.endpoint === 'job/list').length).toBe(jobListOpensBeforeTerminal)
        expect(terminalRows.filter(result => result.kind !== 'ok'), 'exactly one terminal failure').toHaveLength(1)
        offTerminal()
        offTerminal = undefined

        // J6: root close releases the active rosters and a follow paused at an
        // output anchor without waiting for the consumer; a fresh root reads
        // the held Job before opening the Session, then drains the real terminal.
        const rowsAtClose = rowsA.length
        const closedClient = client
        // A terminal roster error has already ended its logical stream; it
        // owes no cancel. Only the still-active rosters are root-close owners.
        const rosterOpensAtClose = mux.opens().filter(open =>
          open.endpoint === 'job/list' && open.socket !== oldSocket && open.streamId !== terminalOpen.streamId)
        await closedClient.close()
        client = undefined
        for (const open of rosterOpensAtClose) {
          await waitCancel('job/list', open.streamId, 'root close releases an active roster')
        }
        await waitCancel('job/follow', resumedOpen.streamId, 'root close releases the abandoned follow')
        const closedNext = await resumed.next()
        expect(closedNext.done).toBe(false)
        assert(!closedNext.done)
        expect(closedNext.value.kind).toBe('closed')
        const afterCloseNext = await resumed.next()
        expect(afterCloseNext.done).toBe(true)
        expect(rowsA.length, 'no late roster callback after root close').toBe(rowsAtClose)
        expect(ok(closedClient.status(), 'closed root terminal status')).toMatchObject({
          transport: 'closed', sessionAccess: 'closed', pendingInteractions: 0,
        })

        reconnect = await attach(scene, host)
        const reRows: Array<NativeResultLike<readonly NativeJob[]>> = []
        offRe = reconnect.observeJobs(sessionId, result => { reRows.push(result) })
        await waitFor('fresh root roster sees held Job before Session open', () => reRows.at(-1),
          result => result?.kind === 'ok' && result.value.some(item => item.id === job.id && item.status === 'running'))
        const resume = reconnect.followJob(sessionId, job.id, { from: nextOffset })[Symbol.asyncIterator]()
        const resumeOpened = await followNextFrame(resume, 'fresh root follow opened before Session open')
        expect(resumeOpened.type).toBe('opened')
        assert(resumeOpened.type === 'opened')
        expect(resumeOpened.from).toBe(nextOffset)
        expect(resumeOpened.job.status).toBe('running')
        const reopened = ok(await reconnect.openSession(sessionId), 'reopen Session with held Job')
        const roster = ok(await reconnect.listSessions(), 'cold Session roster after reconnect')
        expect(roster.some(entry => entry.sessionId === sessionId)).toBe(true)
        const cut = ok(await reopened.history({ throughSeq: seqOf(user), maxMessages: 20 }), 'cold cut history after reconnect')
        expect(cut.records.filter(entry => entry.type === 'event' && entry.event.type === 'user/message'
          && (entry.event.data as { source?: { rpcId?: string } } | undefined)?.source?.rpcId === prompt.requestId)).toHaveLength(1)

        released()
        let tailText = ''
        let tailBytes = nextOffset
        let statusFrame: Extract<NativeJobFollowFrame, { readonly type: 'status' }> | undefined
        for (;;) {
          const frame = await followNextFrame(resume, 'fresh root follow terminal drain')
          if (frame.type === 'output') {
            for (const chunk of frame.chunks) {
              expect(chunk.at).toBe(tailBytes)
              tailText += chunk.text
              tailBytes += Buffer.byteLength(chunk.text, 'utf8')
            }
            expect(frame.next).toBe(tailBytes)
            continue
          }
          expect(frame.type).toBe('status')
          assert(frame.type === 'status')
          statusFrame = frame
          break
        }
        expect(tailText).toBe('c1-job-done')
        expect(tailBytes).toBe(prefixBytes + Buffer.byteLength('c1-job-done', 'utf8'))
        expect(statusFrame).toMatchObject({ job: { id: job.id, status: 'completed' } })
        const resumeDone = await resume.next()
        expect(resumeDone.done).toBe(true)
        const completed = defined(await waitFor('Native completed Job row after reconnect', () => reRows.at(-1),
          result => result?.kind === 'ok' && result.value.some(item => item.id === job.id && item.status === 'completed')),
        'Native completed Job row after reconnect')
        assert(completed.kind === 'ok')
        const settled = await fixtureHelpers.waitForC1WorkEvent(host.jobWorkRoot!,
          event => event.kind === 'job-event' && event.event === 'settled' && event.jobId === job.id,
          'Job settled')
        expect(settled.status).toBe('completed')
        expect(settled.output).toContain('c1-job-done')
        const durableSettled = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'job/settled' && event.data?.jobId === job.id,
          'durable job/settled')
        const durableRegistered = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'job/registered' && event.data?.jobId === job.id,
          'durable job/registered')
        expect(durableRegistered.data?.toolCall?.callId).toBe(toolCall.data?.callId)
        expect(durableSettled.data?.jobId).toBe(job.id)
        const firstTerminal = await waitForPromptTerminal(scene, sessionId, prompt.requestId, 'job prompt')
        expect(durableEvents(scene, sessionId).find(event => event.type === 'turn/end'
          && Number(event.data?.turn) === firstTerminal.turn)?.data)
          .toMatchObject({ reason: { kind: 'completed' } })

        const followup = accepted(await reopened.prompt({ content: [{ type: 'text', text: 'native job followup' }] }), 'post-reconnect followup')
        const followupTerminal = await waitForPromptTerminal(scene, sessionId, followup.requestId, 'post-reconnect followup')
        expect(durableEvents(scene, sessionId).find(event => event.type === 'turn/end'
          && Number(event.data?.turn) === followupTerminal.turn)?.data)
          .toMatchObject({ reason: { kind: 'completed' } })
        expect(durableEvents(scene, sessionId).filter(event => event.type === 'user/message'
          && event.data?.source?.rpcId === prompt.requestId)).toHaveLength(1)
        expect(durableEvents(scene, sessionId).filter(event => event.type === 'job/settled'
          && event.data?.jobId === job.id)).toHaveLength(1)

        pass('jobs-root-resource-access', {
          sessionId,
          secondSessionId: B.sessionId,
          toolCallId: toolCall.data?.callId,
          job,
          jobB,
          unownedId,
          registered,
          opened,
          prefix,
          nextOffset,
          outputCallId: outputCall.data?.callId,
          outputResult: outputResult.data?.message,
          sameObserverRecovery: {
            kind: sameObserverRecovery.kind,
            heldRunning: rosterRows(sameObserverRecovery, 'recovered A Job').some(item => item.id === job.id && item.status === 'running'),
            unownedRunning: rosterRows(sameObserverRecovery, 'recovered unowned Job').some(item => item.id === unownedId && item.status === 'running'),
            excludesB: !rosterRows(sameObserverRecovery, 'recovered A excludes B').some(item => item.id === jobB.id),
          },
          replacementJobStreamId: recoveredFrame.streamId,
          hostAfterJobLoss: {
            instanceId: hostAfterJobLoss.localHost.instanceId,
            hostPid: hostAfterJobLoss.localHost.hostPid,
            sameHostBirth,
          },
          releasedObserverCalls: releasedRows.length,
          releasedObserverCallsBeforeLoss: releasedBeforeOff,
          bFollow: { streamId: bFollowOpen.streamId, from: bOpened.from, status: bStatus.job.status, done: bFollowDone.done },
          stopped,
          alreadyFinished: already,
          lostKillDispatches,
          lostKillReceipt,
          settled,
          settledB,
          settledUnowned,
          terminalFailure: {
            kind: terminalFailure.kind,
            code: 'code' in terminalFailure ? terminalFailure.code : undefined,
            terminalCallbacks: terminalRows.filter(result => result.kind !== 'ok').length,
          },
          durableRegistered,
          durableSettled,
          coldRosterCount: roster.length,
          cutRecords: cut.records.length,
          resumedFrom: resumeOpened.from,
          tail: { text: tailText, next: tailBytes, status: statusFrame.job.status },
          firstTerminal,
          followupRequestId: followup.requestId,
          followupTerminal,
          closedStatus: { transport: 'closed', sessionAccess: 'closed' },
        })
      } finally {
        offTerminal?.()
        offRe?.()
        offB?.()
        offSecond?.()
        released()
        try {
          try {
            await client?.close()
          } finally {
            await reconnect?.close()
          }
        } finally {
          try {
            mux?.dispose()
          } finally {
            await scene.stopHost(host)
          }
        }
      }
    }


    // 6. Approval allow positive control.
    {
      const host = await scene.startHost({ scenario: 'approval-allow' })
      let client: NativeClient | undefined
      try {
        client = await attach(scene, host, { onApproval: async () => 'allowed-once' })
        const { sessionId, session } = await createSession(scene, client, 'approval-allow')
        accepted(await session.prompt({ content: [{ type: 'text', text: 'native approval allow' }] }), 'approval allow prompt')
        const asked = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'approval/asked',
          'approval allow asked')
        const decided = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'approval/decided' && event.data?.id === asked.data?.id,
          'approval allow decided')
        expect(decided.data?.outcome).toBe('allowed-once')
        const result = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === asked.data?.callId,
          'approval allow tool/result')
        expect(result.data?.message?.isError).not.toBe(true)
        const marker = join(host.workloadRoot!, 'approval-allow.marker')
        expect(existsSync(marker)).toBe(true)
        expect(readFileSync(marker, 'utf8')).toBe('c1-approval-allow')
        await waitForTurnEnd(scene, sessionId, Number(nearestTurnStart(durableEvents(scene, sessionId), asked).data?.turn), 'approval allow turn/end')
        pass('approval-allow', { sessionId, asked, decided, result, marker })
      } finally {
        await client?.close()
        await scene.stopHost(host)
      }
    }

    // 7. Approval deny with one authoritative decision and no Host side effect.
    {
      const host = await scene.startHost({ scenario: 'approval-reject' })
      let client: NativeClient | undefined
      try {
        let approvalRequest: Parameters<NonNullable<NativeAttachOptions['onApproval']>>[0] | undefined
        const decision = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onApproval']>>>>()
        client = await attach(scene, host, { onApproval: async request => {
          approvalRequest = request
          return await withAbort(decision.promise, request.signal)
        } })
        const { sessionId, session } = await createSession(scene, client, 'approval-deny')
        accepted(await session.prompt({ content: [{ type: 'text', text: 'native approval reject' }] }), 'approval prompt')
        const request = defined(await waitFor('Approval request', () => approvalRequest, value => value !== undefined), 'Approval request')
        expect(request.toolName).toBe('bash')
        const asked = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'approval/asked' && event.data?.callId === request.callId,
          'approval/asked')
        const pendingState = ok(await client.readSessionState(sessionId), 'approval pending state')
        expect(pendingState.pendingInput).toContain('approval')
        expect(pendingState.running).toBe(true)
        const inputWait = ok(await client.waitSession(sessionId, { timeoutMs: 5000 }), 'approval pending wait')
        expect(inputWait.reason).toBe('input-required')
        expect(inputWait.state.pendingInput).toContain('approval')
        expect(request.signal?.aborted, 'the held approval callback must still own the request').not.toBe(true)
        decision.resolve('rejected')
        const decided = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'approval/decided' && event.data?.id === asked.data?.id,
          'approval/decided')
        expect(decided.data?.outcome).toBe('rejected')
        const result = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === request.callId,
          'rejected tool/result')
        expect(result.data?.message?.isError).toBe(true)
        expect(existsSync(join(host.workloadRoot!, 'approval-reject.marker'))).toBe(false)
        await waitForTurnEnd(scene, sessionId, Number(nearestTurnStart(durableEvents(scene, sessionId), asked).data?.turn), 'approval turn/end')
        const decisions = durableEvents(scene, sessionId).filter(event => event.type === 'approval/decided' && event.data?.id === asked.data?.id)
        expect(decisions).toHaveLength(1)
        expect(decisions[0]?.data?.outcome).toBe('rejected')
        pass('approval-deny', { sessionId, callId: request.callId, asked, decided, result })
      } finally {
        await client?.close()
        await scene.stopHost(host)
      }
    }

    // 6. Official timed Question -> continued projection -> one native reply.
    {
      const host = await scene.startHost({ scenario: 'question', timedQuestion: true, sharedQuestionKey: true })
      let first: NativeClient | undefined
      let second: NativeClient | undefined
      try {
        let firstRequest: Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0] | undefined
        first = await attach(scene, host, { onQuestion: async request => {
          firstRequest ??= request
          if (request !== firstRequest) {
            return await withAbort(new Promise<never>(() => {}), request.signal)
          }
          return await new Promise(resolve => {
            const answer = (): void => resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
            if (request.signal?.aborted === true) answer()
            else request.signal?.addEventListener('abort', answer, { once: true })
          })
        } })
        const created = await createSession(scene, first, 'continued')
        accepted(await created.session.prompt({ content: [{ type: 'text', text: 'native timed question' }] }), 'timed Question prompt')
        const call = await scene.waitForSessionEvent(created.sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
          'timed Question tool/call')
        const callId = String(call.data?.callId)
        const request = defined(await waitFor('timed Question request', () => firstRequest, value => value !== undefined), 'timed Question request')
        expect(request.timed).toBe(true)
        expect(request.callId).toBe(callId)
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-failed' && event.sessionId === created.sessionId,
          'official timed foreground end')
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-projection' && event.callId === callId
            && event.active?.some((item: Record<string, any>) => item.callId === callId && item.state === 'continued'),
          'continued projection')
        await first.close()
        first = undefined

        let continuedRequest: typeof request | undefined
        let continuedOffers = 0
        let aRequest: typeof request | undefined
        let aSessionId = ''
        const answerGate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
        const aGate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
        second = await attach(scene, host, { onQuestion: async incoming => {
          if (aSessionId !== '' && incoming.sessionId === aSessionId) {
            aRequest = incoming
            return await withAbort(aGate.promise, incoming.signal)
          }
          continuedOffers += 1
          continuedRequest = incoming
          return await withAbort(answerGate.promise, incoming.signal)
        } })
        // A separate real Session holds a blocking live Question with the SAME
        // official callId while B's continued offer is delivered on this root.
        const a = await createSession(scene, second, 'continued-live-a')
        aSessionId = a.sessionId
        accepted(await a.session.prompt({ content: [{ type: 'text', text: 'shared key acp-question-blocking' }] }), 'continued live A blocking prompt')
        const aLive = defined(await waitFor('continued live A callback', () => aRequest, value => value !== undefined), 'continued live A callback')
        expect(aLive.callId).toBe(callId)
        expect(aLive.timed).toBe(false)
        const reopened = ok(await second.openSession(created.sessionId), 'reopen continued Session')
        const recovered = defined(await waitFor('continued Native reoffer', () => continuedRequest, value => value !== undefined), 'continued Native reoffer')
        expect(recovered.callId).toBe(callId)
        expect(aLive.signal?.aborted, 'the same-key live A record stays live across B continued').toBe(false)
        const reopenedSibling = ok(await second.openSession(created.sessionId), 'second continued handle while first callback is pending')
        expect(continuedOffers).toBe(1)
        await reopenedSibling.close()
        expect(continuedOffers).toBe(1)
        await a.session.close()
        await waitFor('continued live A callback aborted', () => aLive.signal?.aborted, aborted => aborted === true)
        writeFileSync(host.timedDuplicateBarrierPath!, 'duplicate\n', { mode: 0o600, flag: 'wx' })
        const duplicate = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'answer-probe' && event.phase === 'duplicate',
          'other producer queued the continued reply')
        expect(duplicate.value).toBe(true)
        await waitFor('held continued callback revoked by queued reply', () => recovered.signal?.aborted, aborted => aborted === true)
        expect(continuedOffers, 'a queued reply must not be offered again').toBe(1)
        await waitFor('continued delivery settlement', () => ok(defined(second, 'continued Client').status(), 'continued status').pendingInteractions,
          pending => pending === 1)
        writeFileSync(host.timedAfterBarrierPath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const reply = await scene.waitForSessionEvent(created.sessionId, 0,
          event => event.type === 'user/message' && event.data?.source?.kind === 'user-question-reply'
            && event.data?.source?.callId === callId,
          'durable continued reply')
        await waitForTurnEnd(scene, created.sessionId, Number(nearestTurnStart(durableEvents(scene, created.sessionId), call).data?.turn), 'continued turn/end')
        writeFileSync(host.timedExpiredBarrierPath!, 'expired\n', { mode: 0o600, flag: 'wx' })
        const expired = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'answer-probe' && event.phase === 'expired',
          'expired continued answer')
        expect(expired.value).toBe(false)
        expect(durableEvents(scene, created.sessionId).filter(event =>
          event.type === 'user/message' && event.data?.source?.kind === 'user-question-reply'
          && event.data?.source?.callId === callId)).toHaveLength(1)
        await reopenedSibling.close()
        await reopened.close()
        pass('question-pending-continued', { sessionId: created.sessionId, callId, request, recovered, continuedOffers, reply, duplicate, expired })
      } finally {
        await first?.close()
        await second?.close()
        await scene.stopHost(host)
      }
    }

    // Native continued callback survives exact carrier loss only through an explicit fresh Client root.
    {
      const host = await scene.startHost({ scenario: 'question', timedQuestion: true })
      const origin = defined(host.ready.localHost.origin, 'Native Question Host origin')
      let first: NativeClient | undefined
      let second: NativeClient | undefined
      let mux: NativeMuxControl | undefined
      const originalFetch = globalThis.fetch
      const answerRequests: Array<{ readonly path: string; readonly callId?: string }> = []
      globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, origin)
        if (typeof init?.body === 'string' && init.body.includes('userQuestions/answer')) {
          let callId: string | undefined
          try { callId = JSON.parse(init.body)?.payload?.args?.callId } catch { callId = undefined }
          answerRequests.push({ path: url.pathname, ...callId === undefined ? {} : { callId } })
        }
        return await originalFetch(input, init)
      }
      try {
        mux = await installNativeMuxControl(nativeEntry, origin, { observeEndpoints: ['session/follow'] })
        let liveRequest: Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0] | undefined
        const continuedOffers: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
        const lateOldAnswer = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
        first = await attach(scene, host, { onQuestion: async request => {
          if (liveRequest === undefined) {
            liveRequest = request
            return await new Promise(resolve => {
              const answer = (): void => resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
              if (request.signal?.aborted === true) answer()
              else request.signal?.addEventListener('abort', answer, { once: true })
            })
          }
          continuedOffers.push(request)
          return await lateOldAnswer.promise
        } })
        const created = await createSession(scene, first, 'question-native-answer')
        const prompt = accepted(await created.session.prompt({ content: [{ type: 'text', text: 'native timed answer' }] }), 'native timed answer prompt')
        const call = await scene.waitForSessionEvent(created.sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
          'native answer tool/call')
        const callId = String(call.data?.callId)
        const request = defined(await waitFor('native answer live request', () => liveRequest, value => value !== undefined), 'native answer live request')
        expect(request.callId).toBe(callId)
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-failed' && event.sessionId === created.sessionId,
          'native answer timed foreground end')
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-projection' && event.callId === callId
            && event.active?.some((item: Record<string, any>) => item.callId === callId && item.state === 'continued'),
          'native answer continued projection')
        const heldContinued = defined(await waitFor('native answer held continued callback', () => continuedOffers[0],
          value => value !== undefined), 'native answer held continued callback')
        expect(heldContinued.callId).toBe(callId)
        expect(heldContinued.timed).toBe(true)
        expect(heldContinued.signal?.aborted).not.toBe(true)
        expect(answerRequests).toHaveLength(0)
        const continuedOffersAtLoss = continuedOffers.length
        const follow = defined(await waitFor('native answer exact follow opening', () => mux?.rows().find(row =>
          row.value.type === 'snapshot' && row.value.header?.id === created.sessionId
          && mux!.opens().some(open => open.socket === row.socket && open.streamId === row.streamId && open.endpoint === 'session/follow')),
        row => row !== undefined), 'native answer exact follow opening')
        const beforeLoss = ok(first.status(), 'native answer status before loss')
        expect(beforeLoss.sessionAccess).toBe('current')
        const oldSocket = defined(mux.terminate(follow.socket), 'native answer exact follow socket')
        expect(oldSocket).toBe(follow.socket)
        await waitFor('native answer public generation loss', () => first?.status(),
          result => result?.kind === 'ok' && (result.value.transport !== 'connected'
            || result.value.generationId !== beforeLoss.generationId))
        await waitFor('native answer continued signal revoked', () => heldContinued.signal?.aborted,
          aborted => aborted === true)
        const replacement = defined(await waitFor('native answer replacement public generation', () => first?.status(),
          result => result?.kind === 'ok' && result.value.transport === 'connected'
            && result.value.generationId !== beforeLoss.generationId), 'native answer replacement public generation')
        assert(replacement.kind === 'ok')
        expect(replacement.value.sessionAccess).toBe('expired')
        const replacementRoster = ok(await first.listSessions(), 'native answer replacement raw roster')
        expect(replacementRoster.some(row => row.sessionId === created.sessionId)).toBe(true)
        await new Promise<void>(resolve => { queueMicrotask(resolve) })
        expect(continuedOffers, 'stale aggregate must not reoffer the continued Question after replacement').toHaveLength(continuedOffersAtLoss)
        expect(answerRequests, 'stale aggregate must not answer the continued Question after replacement').toHaveLength(0)
        await settleWithin(first.close(), 'native answer old Client close')
        const closedStatus = ok(first.status(), 'native answer old Client closed status')
        expect(closedStatus.transport).toBe('closed')
        expect(closedStatus.sessionAccess).toBe('closed')
        expect(closedStatus.pendingInteractions).toBe(0)
        expect(closedStatus.generationId).toBeUndefined()
        first = undefined
        lateOldAnswer.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
        await new Promise<void>(resolve => { queueMicrotask(resolve) })
        expect(answerRequests, 'late old continued callback must not dispatch an answer').toHaveLength(0)
        expect(continuedOffers, 'late old callback must not create another continued offer').toHaveLength(continuedOffersAtLoss)
        const hostAfterLoss = await scene.hostStatus(host)
        expect(hostAfterLoss.localHost.instanceId).toBe(host.ready.localHost.instanceId)
        expect(hostAfterLoss.localHost.hostPid).toBe(host.ready.localHost.hostPid)
        if (process.platform === 'darwin') {
          expect(hostAfterLoss.localHost.hostKernelIdentity).toEqual(host.ready.localHost.hostKernelIdentity)
        } else {
          expect(hostAfterLoss.localHost.hostStarttime).toBe(host.ready.localHost.hostStarttime)
        }

        let freshRequest: Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0] | undefined
        second = await attach(scene, host, { onQuestion: async incoming => {
          if (freshRequest !== undefined) {
            return await withAbort(new Promise<never>(() => {}), incoming.signal)
          }
          freshRequest = incoming
          return { answers: [{ id: 'c1-question', selected: ['Proceed'] }] }
        } })
        const reopened = ok(await second.openSession(created.sessionId), 'native answer fresh root open')
        const recovered = defined(await waitFor('native answer fresh continued callback', () => freshRequest,
          value => value !== undefined), 'native answer fresh continued callback')
        expect(recovered.callId).toBe(callId)
        await waitFor('native answer fresh settlement', () => ok(second!.status(), 'native answer fresh status').pendingInteractions,
          pending => pending === 0)
        expect(answerRequests).toHaveLength(1)
        expect(answerRequests[0]).toMatchObject({ path: '/api/userQuestions/answer', callId })
        writeFileSync(host.timedAfterBarrierPath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const reply = await scene.waitForSessionEvent(created.sessionId, 0,
          event => event.type === 'user/message' && event.data?.source?.kind === 'user-question-reply'
            && event.data?.source?.callId === callId,
          'native answered durable reply')
        const terminal = await waitForPromptTerminal(scene, created.sessionId, prompt.requestId, 'native answered turn')
        expect(durableEvents(scene, created.sessionId).find(event => event.type === 'turn/end'
          && Number(event.data?.turn) === terminal.turn)?.data).toMatchObject({ reason: { kind: 'completed' } })
        expect(durableEvents(scene, created.sessionId).filter(event =>
          event.type === 'user/message' && event.data?.source?.kind === 'user-question-reply'
          && event.data?.source?.callId === callId)).toHaveLength(1)
        expect(answerRequests, 'exactly one fresh-root answer RPC must be dispatched').toHaveLength(1)
        await reopened.close()
        pass('question-native-answer-positive', { sessionId: created.sessionId, callId, answeredCallId: callId, continuedOffersAtLoss, replacementGenerationId: replacement.value.generationId, oldCloseStatus: closedStatus, answerRequests, reply, terminal, sameHostBirth: true })
      } finally {
        globalThis.fetch = originalFetch
        try {
          await first?.close()
        } finally {
          try {
            await second?.close()
          } finally {
            try {
              mux?.releaseHeld()
              mux?.dispose()
            } finally {
              await scene.stopHost(host)
            }
          }
        }
      }
    }

    // A caller callback that ignores its signal must not hold Client close forever.
    {
      const host = await scene.startHost({ scenario: 'question', timedQuestion: true })
      let client: NativeClient | undefined
      try {
        let request: Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0] | undefined
        client = await attach(scene, host, { onQuestion: async incoming => {
          request = incoming
          return await new Promise<never>(() => {})
        } })
        const created = await createSession(scene, client, 'noncooperative-question')
        accepted(await created.session.prompt({ content: [{ type: 'text', text: 'native noncooperative question acp-question-blocking' }] }), 'noncooperative question prompt')
        const received = defined(await waitFor('noncooperative Question request', () => request, value => value !== undefined), 'noncooperative Question request')
        await settleWithin(client.close(), 'close with noncooperative Question callback')
        client = undefined
        expect(received.signal?.aborted).toBe(true)
        expect(durableEvents(scene, created.sessionId).some(event =>
          event.type === 'user/message' && event.data?.source?.kind === 'user-question-reply')).toBe(false)
        pass('noncooperative-callback-close', { sessionId: created.sessionId, callId: received.callId, closed: true })
      } finally {
        await client?.close()
        await scene.stopHost(host)
      }
    }

    // 7. Official Plan command/readback and exit_plan_mode approval.
    {
      const host = await scene.startHost({ scenario: 'plan-review' })
      let first: NativeClient | undefined
      try {
        let planRequest: Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0] | undefined
        const planDecision = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
        first = await attach(scene, host, { onQuestion: async request => {
          planRequest = request
          return await withAbort(planDecision.promise, request.signal)
        } })
        const created = await createSession(scene, first, 'plan')
        const entered = await created.session.command({ line: '/plan' })
        expect(entered.kind, resultSummary(entered)).toBe('completed')
        assert(entered.kind === 'completed')
        expect(entered.result.kind).toBe('success')
        await waitFor('Plan active readback', async () => ok(await first!.readConfiguration(created.sessionId), 'Plan configuration').plan,
          plan => plan?.active === true)
        const off = committed(await created.session.selectPlanMode(false), 'Plan off readback')
        expect(off.active).toBe(false)
        const on = committed(await created.session.selectPlanMode(true), 'Plan on readback')
        expect(on.active).toBe(true)
        const planPrompt = accepted(await created.session.prompt({ content: [{ type: 'text', text: 'Present the plan FR8_PLAN_APPROVE' }] }), 'Plan prompt')
        const call = await scene.waitForSessionEvent(created.sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'exit_plan_mode',
          'exit_plan_mode tool/call', 30_000)
        const request = defined(await waitFor('Plan review request', () => planRequest, value => value !== undefined, 30_000), 'Plan review request')
        expect(request.questions[0]?.intent?.kind).toBe('plan-review')
        expect(request.questions[0]?.detail).toContain('FR8_PLAN_TAIL_END')
        expect(call.data?.callId).toBe(request.callId)
        planDecision.resolve({ answers: [{ id: 'plan-review', selected: ['Approve'] }] })
        const result = await scene.waitForSessionEvent(created.sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === request.callId,
          'Plan approved tool/result')
        expect(result.data?.message?.isError).not.toBe(true)
        expect(eventText(result)).toContain('Plan approved')
        const resultIndex = eventIndex(durableEvents(scene, created.sessionId), result)
        const modeOff = await scene.waitForSessionEvent(created.sessionId, resultIndex + 1,
          event => event.type === 'plan/mode' && event.data?.active === false,
          'Plan mode off after approval')
        expect(seqOf(modeOff)).toBeGreaterThan(seqOf(result))
        await waitFor('Plan inactive projection', async () => ok(await first!.readConfiguration(created.sessionId), 'Plan final configuration').plan,
          plan => plan?.active === false)
        pass('plan', { sessionId: created.sessionId, prompt: planPrompt, callId: request.callId, request, result, modeOff })
      } finally {
        await first?.close()
        await scene.stopHost(host)
      }
    }

    // 8. Real image bytes -> durable ref -> model request -> verified readback.
    {
      const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#20a040' } }).png().toBuffer()
      const host = await scene.startHost({ scenario: 'acp-po4a', imageProbe: true, imageSha256: digest(png) })
      let client: NativeClient | undefined
      let mux: NativeMuxControl | undefined
      let otherSession: NativeSession | undefined
      let primary: unknown
      try {
        client = await attach(scene, host)
        const { sessionId, session } = await createSession(scene, client, 'image')
        const imageCatalog = ok(await client.modelCatalog(), 'image model catalog')
        expect(imageCatalog.groups.find(group => group.id === 'c1-qualification')?.models.some(model => model.id === 'c1-text-only')).toBe(true)
        committed(await session.selectModel({ provider: 'c1-qualification', model: 'c1-text-only' }), 'select text-only model')
        const beforeNegative = durableEvents(scene, sessionId).filter(event => event.type === 'user/message').length
        const negative = await session.prompt({ content: [
          { type: 'text', text: 'native unsupported image' },
          { type: 'image', mediaType: 'image/png', bytes: png, name: 'unsupported.png' },
        ] })
        expect(negative.kind, `text-only image prompt must be rejected: ${resultSummary(negative)}`).toBe('rejected')
        const negativeEvents = durableEvents(scene, sessionId)
        expect(negativeEvents.filter(event => event.type === 'user/message').length).toBe(beforeNegative)
        expect(negativeEvents.some(event => event.type === 'turn/start')).toBe(false)
        committed(await session.selectModel({ provider: 'c1-qualification', model: 'c1' }), 'restore image-capable model')
        const prompt = accepted(await session.prompt({ content: [
          { type: 'text', text: 'native image input' },
          { type: 'image', mediaType: 'image/png', bytes: png, name: 'native.png' },
        ] }), 'image prompt')
        const user = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'user/message' && event.data?.source?.rpcId === prompt.requestId,
          'image durable user/message')
        const image = (user.data?.content ?? []).find((part: Record<string, any>) => part.type === 'image')?.attachment as NativeImageAttachmentRef
        expect(image).toBeDefined()
        expect(image.mediaType).toBe('image/png')
        expect(image.bytes).toBe(png.byteLength)
        const promptEvidencePath = scene.installation.base.env.SPLIT_PROCESS_PROMPT_EVIDENCE
        const modelRow = await waitFor('model request userImages', () => {
          if (!existsSync(promptEvidencePath)) return undefined
          const text = readFileSync(promptEvidencePath, 'utf8')
          if (!text.endsWith('\n')) return undefined
          return text.slice(0, -1).split('\n').filter(Boolean).map(line => JSON.parse(line))
            .find(row => row.userImages?.some((entry: Record<string, any>) => entry.attachmentId === image.attachmentId))
        }, value => value !== undefined)
        expect(modelRow.userImages).toContainEqual(expect.objectContaining({
          attachmentId: image.attachmentId,
          mediaType: 'image/png',
          bytes: png.byteLength,
        }))
        const stored = ok(await client.readAttachment(sessionId, image), 'readAttachment')
        expect(stored.attachment.attachmentId).toBe(image.attachmentId)
        expect(stored.data.byteLength).toBe(png.byteLength)
        expect(digest(stored.data)).toBe(digest(png))

        // The complete official reference plus its real authorization scope is
        // sufficient: another ordinary Session of the same Host can read the
        // same image without the reference appearing in its history.
        const other = await createSession(scene, client, 'image-other')
        otherSession = other.session
        mux = await installNativeMuxControl(nativeEntry, defined(host.ready.localHost.origin, 'image Host origin'), {
          observeEndpoints: ['session/follow'],
        })
        const followOpensBeforeCross = mux.opens().filter(open => open.endpoint === 'session/follow').length
        const originalCrossFetch = globalThis.fetch
        const attachmentCalls: Array<{ readonly sessionId?: string }> = []
        let pageDispatches = 0
        globalThis.fetch = async (input, init) => {
          const method = methodOf(init)
          if (method === 'session/page') pageDispatches += 1
          if (method === 'session/attachment' && typeof init?.body === 'string') {
            const envelope = JSON.parse(init.body) as {
              readonly payload?: { readonly args?: { readonly request?: { readonly sessionId?: string } } }
            }
            attachmentCalls.push(envelope.payload?.args?.request ?? {})
          }
          return await originalCrossFetch(input, init)
        }
        let cross: Awaited<ReturnType<NativeClient['readAttachment']>>
        try {
          cross = await client.readAttachment(other.sessionId, image)
        } finally {
          globalThis.fetch = originalCrossFetch
        }
        const crossRead = ok(cross, 'cross-session image read')
        expect(crossRead.attachment).toEqual(stored.attachment)
        expect(crossRead.data.byteLength).toBe(png.byteLength)
        expect(digest(crossRead.data)).toBe(digest(png))
        expect(attachmentCalls).toHaveLength(1)
        expect(attachmentCalls[0]?.sessionId).toBe(other.sessionId)
        expect(pageDispatches, 'the direct image reference read scans no Session history').toBe(0)
        expect(mux.opens().filter(open => open.endpoint === 'session/follow').length,
          'the direct image reference read opens no Session follow').toBe(followOpensBeforeCross)

        const invalidRef = await client.readAttachment(sessionId, { ...image, bytes: image.bytes + 1 })
        expect(invalidRef.kind, JSON.stringify(invalidRef)).toBe('rejected')
        expect(invalidRef).not.toHaveProperty('value')

        // The image RPC has no official business signal; the local wrapper
        // settles the caller cancellation after the real Host response has
        // already succeeded, then releases that held response. Every wait is
        // bounded and conditional on the request actually starting, so a
        // dispatch/fetch failure cannot hang the block or skip cleanup.
        const gate = Promise.withResolvers<void>()
        let heldStarted = false
        let heldOutcome: { readonly response?: Response; readonly error?: unknown } | undefined
        let heldPayload: { readonly result?: { readonly ok?: boolean; readonly value?: { readonly data?: unknown } } } | undefined
        let heldWork: Promise<Response> | undefined
        const heldFetch = globalThis.fetch
        globalThis.fetch = (input, init) => {
          if (methodOf(init) !== 'session/attachment') return heldFetch(input, init)
          heldStarted = true
          const work = (async () => {
            let response: Response
            try {
              response = await heldFetch(input, init)
            } catch (error) {
              heldOutcome = { error }
              throw error
            }
            try {
              heldPayload = await response.clone().json() as typeof heldPayload
            } catch (error) {
              heldOutcome = { error }
              throw error
            }
            heldOutcome = { response }
            await gate.promise
            return response
          })()
          heldWork = work
          return work
        }
        const cancel = new AbortController()
        const heldRead = client.readAttachment(sessionId, image, { signal: cancel.signal })
        let cancelledRead: Awaited<typeof heldRead> | undefined
        let heldPrimary: unknown
        try {
          const held = defined(await waitFor('image read response held after real Host success', () => heldOutcome,
            value => value !== undefined, 20_000), 'held image response')
          if (held.error !== undefined) throw held.error
          expect(heldPayload?.result?.ok, JSON.stringify(heldPayload)).toBe(true)
          expect(typeof heldPayload?.result?.value?.data, 'the held response carries real attachment bytes').toBe('string')
          cancel.abort(new Error('qualification: caller aborted image read'))
          cancelledRead = await settleWithin(heldRead, 'image caller cancellation', 30_000)
        } catch (error) {
          heldPrimary = error
          throw error
        } finally {
          // Restore the process-global fetch before any potentially rejecting
          // cleanup await, and release the gate synchronously.
          gate.resolve()
          if (!cancel.signal.aborted) cancel.abort(new Error('qualification: image control cleanup'))
          globalThis.fetch = heldFetch
          const heldCleanup: unknown[] = []
          if (heldStarted && heldWork !== undefined) {
            try { await settleWithin(heldWork, 'image held fetch settlement', 30_000) } catch (error) { heldCleanup.push(error) }
          }
          try { await settleWithin(heldRead, 'image held read settlement', 30_000) } catch (error) { heldCleanup.push(error) }
          if (heldCleanup.length > 0) {
            if (heldPrimary !== undefined) {
              throw new AggregateError([heldPrimary, ...heldCleanup], 'held image control and cleanup failed')
            }
            throw heldCleanup[0]
          }
        }
        expect(defined(cancelledRead, 'cancelled image read')).toMatchObject({
          kind: 'unavailable',
          code: 'NATIVE_READ_CANCELLED',
        })
        const freshRead = ok(await client.readAttachment(sessionId, image), 'fresh image read after cancellation')
        expect(digest(freshRead.data)).toBe(digest(png))
        expect((await scene.hostStatus(host)).localHost.instanceId).toBe(host.ready.localHost.instanceId)

        const terminal = await waitForPromptTerminal(scene, sessionId, prompt.requestId, 'image prompt')
        const imageProbePath = defined(host.imageProbePath, 'Host image probe path')
        const hostImageProbe = await waitFor<Record<string, any>[]>('Host image probe digest', () => {
          if (!existsSync(imageProbePath)) return []
          const text = readFileSync(imageProbePath, 'utf8')
          if (!text.endsWith('\n')) return []
          return text.slice(0, -1).split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, any>)
        }, rows => rows.some(row => row.attachmentId === image.attachmentId))
        const probe = defined(hostImageProbe.find(row => row.attachmentId === image.attachmentId), 'Host image probe row')
        expect(probe.success, JSON.stringify(probe)).toBe(true)
        expect(probe.sha256).toBe(digest(png))
        expect(probe.bytes).toBe(png.byteLength)
        pass('image', {
          sessionId,
          inputBytes: png.byteLength,
          inputSha256: digest(png),
          attachment: image,
          modelRow,
          readBackBytes: stored.data.byteLength,
          readBackSha256: digest(stored.data),
          hostImageProbePath: host.imageProbePath,
          hostImageProbe,
          textOnlyNegative: negative,
          crossScope: {
            sessionId: other.sessionId,
            attachmentId: crossRead.attachment.attachmentId,
            bytes: crossRead.data.byteLength,
            sha256: digest(crossRead.data),
            attachmentSessionId: attachmentCalls[0]?.sessionId,
            pageDispatches,
            followOpens: 0,
          },
          invalidRef: { kind: invalidRef.kind, code: invalidRef.kind === 'rejected' ? invalidRef.code : undefined },
          cancellation: {
            kind: defined(cancelledRead, 'cancelled image read').kind,
            code: 'code' in defined(cancelledRead, 'cancelled image read') ? (defined(cancelledRead, 'cancelled image read') as { code?: string }).code : undefined,
            freshSha256: digest(freshRead.data),
          },
          terminal,
        })
      } catch (error) {
        primary = error
        throw error
      } finally {
        const cleanupErrors: unknown[] = []
        try {
          await otherSession?.close()
        } catch (error) {
          cleanupErrors.push(error)
        }
        try {
          await client?.close()
        } catch (error) {
          cleanupErrors.push(error)
        }
        try {
          mux?.dispose()
        } catch (error) {
          cleanupErrors.push(error)
        }
        try {
          await scene.stopHost(host)
        } catch (error) {
          cleanupErrors.push(error)
        }
        if (cleanupErrors.length > 0) {
          if (primary !== undefined) {
            throw new AggregateError([primary, ...cleanupErrors], 'image qualification and cleanup both failed')
          }
          if (cleanupErrors.length === 1) throw cleanupErrors[0]
          throw new AggregateError(cleanupErrors, 'image qualification cleanup failed')
        }
      }
    }

    // 9. Real child observation, continuity and terminal history.
    {
      const host = await scene.startHost({ scenario: 'child', holdChild: true })
      const childOriginalFetch = globalThis.fetch
      const childHandles: NativeSession[] = []
      const childPageRequests: Array<Record<string, any>> = []
      const childPageGates: Array<() => void> = []
      let holdChildPages = false
      let client: NativeClient | undefined
      let mux: NativeMuxControl | undefined
      try {
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) === 'session/page' && typeof init?.body === 'string') {
            const message = JSON.parse(init.body) as Record<string, any>
            const request = message.payload?.args?.request
            if (request?.address !== undefined) childPageRequests.push(request)
            const response = await childOriginalFetch(input, init)
            if (holdChildPages && request?.address?.kind === 'subagent') {
              const gate = Promise.withResolvers<void>()
              childPageGates.push(gate.resolve)
              await gate.promise
            }
            return response
          }
          return await childOriginalFetch(input, init)
        }
        mux = await installNativeMuxControl(nativeEntry, host.ready.localHost.origin!, {
          observeEndpoints: ['job/list', '$events', 'session/follow'],
        })
        client = await attach(scene, host)

        // S1: two real typed reads of the original settings; the two captures
        // stay distinct while the numeric revision is the same.
        let initialSettingsDescribes = 0
        let initialSettingsMutates = 0
        const initialSettingsFetch = globalThis.fetch
        globalThis.fetch = async (input, init) => {
          const method = methodOf(init)
          if (method === 'settings/describe') initialSettingsDescribes += 1
          if (method === 'settings/mutate') initialSettingsMutates += 1
          return await initialSettingsFetch(input, init)
        }
        let settingsA: NativeSubagentModelSettings
        let settingsB: NativeSubagentModelSettings
        try {
          settingsA = ok(await client.readSubagentModelSettings(), 'subagent Settings read A')
          settingsB = ok(await client.readSubagentModelSettings(), 'subagent Settings read B')
        } finally {
          globalThis.fetch = initialSettingsFetch
        }
        expect(initialSettingsDescribes, 'each typed read dispatches one real settings/describe').toBe(2)
        expect(initialSettingsMutates).toBe(0)
        expect(settingsA.writable).toBe(true)
        expect(settingsA.revision).toBe(settingsB.revision)
        expect(settingsA.effective).toEqual({ enabled: false, allowedModels: [] })
        expect(settingsA.inherited).toEqual({ enabled: false, allowedModels: [] })
        expect(settingsA.expected).not.toBe(settingsB.expected)
        expect(Object.isFrozen(settingsA.expected), 'the original-read capture is runtime-immutable').toBe(true)
        expect(Object.isFrozen(settingsB.expected), 'the original-read capture is runtime-immutable').toBe(true)
        expect(settingsA).not.toBe(settingsB)

        // The old top-level parent is a real Agent with a real durable title
        // and no model-selection policy before the setting is modified.
        const oldPolicyCwd = join(scene.workDir, 'native-pr3-settings-old-cwd')
        mkdirSync(oldPolicyCwd, { recursive: true, mode: 0o700 })
        const oldParent = committed(await client.createSession({ cwd: oldPolicyCwd, agentPreset: 'standard' }), 'old policy parent create')
        const oldOpened = ok(await client.openSession(oldParent.sessionId), 'old policy parent open')
        const oldTitle = 'native pr3 old policy parent'
        expect(committed(await oldOpened.rename(oldTitle), 'old policy parent rename').title).toBe(oldTitle)
        await oldOpened.close()
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'agent-created' && event.agentId === oldParent.sessionId,
          'old policy parent real Agent creation')
        const oldTitleEvent = await scene.waitForSessionEvent(oldParent.sessionId, 0,
          event => event.type === 'session/title' && event.data?.title === oldTitle,
          'old parent durable title')
        const oldEvents = durableEvents(scene, oldParent.sessionId)
        expect(oldEvents.length, 'the old parent durable log must be readable').toBeGreaterThan(0)
        expect(seqOf(oldTitleEvent)).toBeGreaterThan(0)
        expect(oldEvents.some(event => event.type === 'session/title' && event.data?.title === oldTitle)).toBe(true)
        expect(oldEvents.some(event => event.type === 'subagent/model-selection-policy')).toBe(false)

        // A: one two-field CAS write at the original read revision; the ACK is
        // then confirmed by exactly one fresh authoritative readback.
        const writeABodies: Array<Record<string, any>> = []
        let writeAMutates = 0
        let describeBeforeMutation = 0
        let describeAfterMutation = 0
        let mutationSeen = false
        const writeAFetch = globalThis.fetch
        globalThis.fetch = async (input, init) => {
          const method = methodOf(init)
          if (method === 'settings/mutate') {
            writeAMutates += 1
            mutationSeen = true
            if (typeof init?.body === 'string') writeABodies.push(JSON.parse(init.body) as Record<string, any>)
          } else if (method === 'settings/describe') {
            if (mutationSeen) describeAfterMutation += 1
            else describeBeforeMutation += 1
          }
          return await writeAFetch(input, init)
        }
        let writeA: Awaited<ReturnType<NativeClient['setSubagentModelSettings']>>
        try {
          writeA = await client.setSubagentModelSettings({
            expected: settingsA.expected,
            enabled: true,
            allowedModels: [{ provider: 'c1-qualification', model: 'c1' }],
          })
        } finally {
          globalThis.fetch = writeAFetch
        }
        expect(writeA.kind, resultSummary(writeA)).toBe('confirmed')
        assert(writeA.kind === 'confirmed')
        expect(writeAMutates, 'the two fields are one official mutate').toBe(1)
        expect(describeBeforeMutation, 'the write never pre-reads a newer revision').toBe(0)
        expect(describeAfterMutation, 'the ACK is confirmed by exactly one fresh describe').toBe(1)
        const writeAArgs = writeABodies[0]?.payload?.args
        expect(writeAArgs?.ns).toBe('subagent-model-selection-settings')
        expect(writeAArgs?.expectedRevision).toBe(settingsA.revision)
        expect(writeAArgs?.ops).toEqual([
          { op: 'set', path: ['enabled'], value: true },
          { op: 'set', path: ['allowedModels'], value: [{ provider: 'c1-qualification', model: 'c1' }] },
        ])
        expect(writeA.value.effective).toEqual({ enabled: true, allowedModels: [{ provider: 'c1-qualification', model: 'c1' }] })
        expect(writeA.value.revision).toBeGreaterThanOrEqual(settingsA.revision)
        expect(writeA.value.expected).not.toBe(settingsA.expected)

        // B keeps the ORIGINAL revision: the Host CAS refuses it and the
        // approved A value stays authoritative.
        let conflictMutates = 0
        let conflictDescribes = 0
        const conflictFetch = globalThis.fetch
        globalThis.fetch = async (input, init) => {
          const method = methodOf(init)
          if (method === 'settings/mutate') conflictMutates += 1
          if (method === 'settings/describe') conflictDescribes += 1
          return await conflictFetch(input, init)
        }
        let conflict: Awaited<ReturnType<NativeClient['setSubagentModelSettings']>>
        try {
          conflict = await client.setSubagentModelSettings({ expected: settingsB.expected, enabled: false, allowedModels: [] })
        } finally {
          globalThis.fetch = conflictFetch
        }
        expect(conflict).toMatchObject({ kind: 'rejected', code: 'settings/conflict' })
        expect(conflictMutates, 'the stale write dispatches exactly once').toBe(1)
        expect(conflictDescribes, 'a rejected conflict performs no readback').toBe(0)
        const afterConflict = ok(await client.readSubagentModelSettings(), 'Settings read after conflict')
        expect(afterConflict.effective).toEqual({ enabled: true, allowedModels: [{ provider: 'c1-qualification', model: 'c1' }] })

        // Invalid input and a fabricated capture refuse before any mutate.
        let invalidSettingsMutates = 0
        const invalidSettingsFetch = globalThis.fetch
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) === 'settings/mutate') invalidSettingsMutates += 1
          return await invalidSettingsFetch(input, init)
        }
        try {
          for (const invalid of [
            { expected: settingsA.expected, enabled: true, allowedModels: [] },
            { expected: settingsA.expected, enabled: false, allowedModels: [{ provider: 'c1', model: 'c1' }, { provider: 'c1', model: 'c1' }] },
            { expected: settingsA.expected, enabled: 'yes', allowedModels: [] },
          ]) {
            await expect(client.setSubagentModelSettings(invalid as never)).rejects.toMatchObject({ code: 'NATIVE_CLIENT_INVALID_INPUT' })
          }
          const fabricated = await client.setSubagentModelSettings({
            expected: {} as never,
            enabled: false,
            allowedModels: [],
          })
          expect(fabricated, resultSummary(fabricated)).toMatchObject({ kind: 'rejected', code: 'NATIVE_SETTINGS_EXPECTED_FOREIGN' })
          // A genuine capture exposes neither its class constructor nor the
          // internal inspector through the prototype chain.
          expect(Object.getPrototypeOf(settingsA.expected),
            'the original-read capture must not expose its class prototype').toBeNull()
          expect((settingsA.expected as unknown as Record<string, unknown>).constructor,
            'the original-read capture must not expose its constructor').toBeUndefined()
          // A slot-less lookalike is not a capture: it must refuse through the
          // typed foreign result before dispatch instead of throwing while
          // private fields are unpacked.
          const lookalike = Object.create(Object.getPrototypeOf(settingsA.expected)) as never
          const lookalikeResult = await client.setSubagentModelSettings({
            expected: lookalike,
            enabled: false,
            allowedModels: [],
          })
          expect(lookalikeResult, resultSummary(lookalikeResult)).toMatchObject({ kind: 'rejected', code: 'NATIVE_SETTINGS_EXPECTED_FOREIGN' })
          expect(invalidSettingsMutates, 'invalid, fabricated or slot-less capture input dispatches no mutate').toBe(0)
        } finally {
          globalThis.fetch = invalidSettingsFetch
        }
        pass('subagent-settings-cas', {
          initialRevision: settingsA.revision,
          confirmedRevision: writeA.value.revision,
          effective: writeA.value.effective,
          inherited: writeA.value.inherited,
          mutateOps: writeAArgs?.ops,
          conflictCode: conflict.kind === 'rejected' ? conflict.code : undefined,
          conflictDispatches: conflictMutates,
          invalidDispatches: invalidSettingsMutates,
          oldParentNoPolicy: !oldEvents.some(event => event.type === 'subagent/model-selection-policy'),
          oldTitle,
        })

        const { sessionId, session, workspacePath } = await createSession(scene, client, 'child')

        // S2: the existing parent was created under enabled A, so its durable
        // policy is A; the delivery-controlled writes below never rewrite an
        // existing Agent or Session policy.
        const parentPolicy = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'subagent/model-selection-policy',
          'new parent durable model-selection policy')
        expect(parentPolicy.data?.allowedModels).toEqual([{ provider: 'c1-qualification', model: 'c1' }])
        expect(durableEvents(scene, oldParent.sessionId).length,
          'the old parent durable log stays readable').toBeGreaterThan(0)
        expect(durableEvents(scene, oldParent.sessionId).filter(event => event.type === 'subagent/model-selection-policy'),
          'the old parent policy must stay absent').toHaveLength(0)
        {
          // The official ACK is real; only the readback delivery is lost.
          const freshBeforeUnverified = ok(await client.readSubagentModelSettings(), 'Settings capture before unverified readback')
          let unverifiedMutates = 0
          let unverifiedDescribes = 0
          let mutationAcked = false
          let readbackObserved = false
          const unverifiedFetch = globalThis.fetch
          globalThis.fetch = async (input, init) => {
            const method = methodOf(init)
            if (method === 'settings/mutate') {
              unverifiedMutates += 1
              const response = await unverifiedFetch(input, init)
              const observed = await response.clone().json() as Record<string, any>
              assert(observed.result?.ok === true)
              mutationAcked = true
              return response
            }
            if (method === 'settings/describe' && mutationAcked && !readbackObserved) {
              unverifiedDescribes += 1
              readbackObserved = true
              // Observe the real Host descriptor, then drop only delivery.
              const response = await unverifiedFetch(input, init)
              await response.clone().json()
              throw new Error('native PR3 controlled readback delivery loss')
            }
            return await unverifiedFetch(input, init)
          }
          let unverified: Awaited<ReturnType<NativeClient['setSubagentModelSettings']>>
          try {
            unverified = await client.setSubagentModelSettings({
              expected: freshBeforeUnverified.expected,
              enabled: false,
              allowedModels: [{ provider: 'c1-qualification', model: 'c1' }],
            })
          } finally {
            globalThis.fetch = unverifiedFetch
          }
          expect(unverified.kind, resultSummary(unverified)).toBe('accepted-unverified')
          expect(unverifiedMutates).toBe(1)
          expect(unverifiedDescribes).toBe(1)
          expect(unverified).not.toHaveProperty('value')
          const afterUnverified = ok(await client.readSubagentModelSettings(), 'independent read after unverified ACK')
          expect(afterUnverified.effective).toEqual({ enabled: false, allowedModels: [{ provider: 'c1-qualification', model: 'c1' }] })

          // The real success response is observed then dropped: the SDK stays
          // unknown, dispatches once and performs no automatic readback.
          const freshBeforeUnknown = ok(await client.readSubagentModelSettings(), 'Settings capture before lost ACK')
          let unknownMutates = 0
          let unknownDescribes = 0
          let lostResponseObserved: Record<string, any> | undefined
          const lostFetch = globalThis.fetch
          globalThis.fetch = async (input, init) => {
            const method = methodOf(init)
            if (method === 'settings/mutate') {
              unknownMutates += 1
              const response = await lostFetch(input, init)
              lostResponseObserved = await response.clone().json() as Record<string, any>
              throw new Error('native PR3 controlled settings ACK loss')
            }
            if (method === 'settings/describe') unknownDescribes += 1
            return await lostFetch(input, init)
          }
          let lost: Awaited<ReturnType<NativeClient['setSubagentModelSettings']>>
          try {
            lost = await client.setSubagentModelSettings({
              expected: freshBeforeUnknown.expected,
              enabled: false,
              allowedModels: [],
            })
          } finally {
            globalThis.fetch = lostFetch
          }
          expect(lost.kind, resultSummary(lost)).toBe('unknown')
          expect(unknownMutates).toBe(1)
          expect(unknownDescribes, 'a lost ACK is never converted by a readback').toBe(0)
          expect(lostResponseObserved?.result?.ok, 'the lost response was a real official ACK').toBe(true)
          const afterUnknown = ok(await client.readSubagentModelSettings(), 'independent read after lost ACK')
          expect(afterUnknown.effective).toEqual({ enabled: false, allowedModels: [] })
          pass('subagent-settings-delivery', {
            acceptedUnverified: { kind: unverified.kind, mutates: unverifiedMutates, readbacks: unverifiedDescribes },
            unknown: { kind: lost.kind, mutates: unknownMutates, describes: unknownDescribes, observedAck: lostResponseObserved?.result?.ok },
            confirmedAfterUnverified: afterUnverified.effective,
            confirmedAfterUnknown: afterUnknown.effective,
          })
        }

        const childPng = await sharp({
          create: { width: 3, height: 2, channels: 3, background: '#c04080' },
        }).png().toBuffer()
        const childPngPath = join(workspacePath, 'native-child-image.png')
        writeFileSync(childPngPath, childPng, { mode: 0o600, flag: 'wx' })
        const childImageMarker = `native-resource-child-image:${encodeURIComponent(childPngPath)}:end`
        const snapshots: Array<NativeResultLike<NativeSubagentSnapshot>> = []
        const offFirst = session.observeSubagents(result => { snapshots.push(result) })
        const offSecond = session.observeSubagents(result => { snapshots.push(result) })
        const parentPrompt = accepted(await session.prompt({
          content: [{ type: 'text', text: `native child parent ${childImageMarker}` }],
        }), 'child parent prompt')
        const running = defined(await waitFor('Native running child', () => snapshots.at(-1),
          result => result?.kind === 'ok' && result.value.descendants.some(entry => entry.kind === 'child' && entry.activity === 'running')), 'Native running child')
        assert(running.kind === 'ok')
        const child = running.value.descendants.find(entry => entry.kind === 'child' && entry.activity === 'running')!
        assert(child.kind === 'child')
        expect(child.id).not.toBe(sessionId)
        expect(child.parentId).toBe(sessionId)
        // The discovered child inherits the exact parent policy A before its
        // first model step; neither existing parent was rewritten by the later
        // global setting changes.
        const childPolicy = await scene.waitForSessionEvent(child.id, 0,
          event => event.type === 'subagent/model-selection-policy',
          'child inherited model-selection policy')
        expect(childPolicy.data?.allowedModels).toEqual([{ provider: 'c1-qualification', model: 'c1' }])
        const childFirstStep = await scene.waitForSessionEvent(child.id, 0,
          event => event.type === 'step/start',
          'child first model step')
        expect(seqOf(childPolicy), 'the inherited policy initializes before the first model step').toBeLessThan(seqOf(childFirstStep))
        const parentPolicyEvents = durableEvents(scene, sessionId).filter(event => event.type === 'subagent/model-selection-policy')
        expect(parentPolicyEvents).toHaveLength(1)
        expect(parentPolicyEvents[0]?.data?.allowedModels).toEqual([{ provider: 'c1-qualification', model: 'c1' }])
        expect(durableEvents(scene, oldParent.sessionId).filter(event => event.type === 'subagent/model-selection-policy'),
          'the old parent gained no policy from the later writes').toHaveLength(0)
        pass('subagent-settings-consumer', {
          parentSessionId: sessionId,
          childSessionId: child.id,
          parentPolicy: parentPolicyEvents[0]?.data,
          childPolicy: childPolicy.data,
          childPolicySeq: seqOf(childPolicy),
          childFirstStepSeq: seqOf(childFirstStep),
          oldParentPolicyAbsent: true,
        })
        const call = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'subagent',
          'subagent tool/call')
        const catalog = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'subagent/catalog' && event.data?.childId === child.id,
          'subagent/catalog child identity')
        expect(seqOf(catalog)).toBeGreaterThan(seqOf(call))
        expect(['one-shot', 'continuable']).toContain(child.mode)
        const childAddress = {
          kind: 'subagent',
          parentSessionId: sessionId,
          childSessionId: child.id,
          mode: child.mode,
        }
        const childUser = await scene.waitForSessionEvent(child.id, 0,
          event => event.type === 'user/message' && eventText(event).includes('c1-child-task'),
          'child durable user event')
        const childDurableHistory = durableEvents(scene, child.id)
        expect((childDurableHistory[0] as unknown as { readonly isSeeded?: unknown } | undefined)?.isSeeded).toBe(false)
        const childUsers = childDurableHistory.filter(event => event.type === 'user/message')
        const newerChildUser = defined(childUsers.find(event => seqOf(event) > seqOf(childUser)), 'newer child-owned user event')
        const newerMessageId = (newerChildUser.data as Record<string, any> | undefined)?.id
        const childMessageId = (childUser.data as Record<string, any> | undefined)?.id
        expect(typeof newerMessageId).toBe('string')
        expect(typeof childMessageId).toBe('string')
        expect(newerMessageId).not.toBe(childMessageId)
        expect(seqOf(newerChildUser)).toBeGreaterThan(seqOf(childUser))
        const fixedCut = seqOf(newerChildUser)
        const childRead = ok(await client.readSession(child.id, { maxMessages: 1, throughSeq: fixedCut }), 'bounded public child root read')
        const childReadEvent = defined(childRead.records.find(entry => entry.type === 'event'), 'bounded child event')
        expect(childRead.records).toHaveLength(1)
        expect(childReadEvent.type === 'event' && childReadEvent.event.seq).toBe(fixedCut)
        expect(eventText(childReadEvent.type === 'event' ? childReadEvent.event as unknown as SessionEvent : undefined)).toBe(eventText(newerChildUser))
        expect(childReadEvent.type === 'event' && (childReadEvent.event.data as Record<string, any>).id).toBe(newerMessageId)
        expect(childRead.cursor).toBe(fixedCut)
        expect(childRead.hasMore).toBe(true)
        const addressedRootPageAddress = childPageRequests.at(-1)?.address
        expect(addressedRootPageAddress).toEqual(childAddress)
        const older = ok(await client.readSession(child.id, {
          maxMessages: 1,
          beforeSeq: fixedCut,
          throughSeq: fixedCut,
        }), 'older bounded public child page')
        const olderEvent = defined(older.records.find(entry => entry.type === 'event'), 'older child event')
        expect(older.records).toHaveLength(1)
        expect(olderEvent.type === 'event' && olderEvent.event.seq).toBe(seqOf(childUser))
        expect(olderEvent.type === 'event' && olderEvent.event.seq < fixedCut).toBe(true)
        expect(older.records.some(entry => entry.type === 'event' && entry.event.seq === fixedCut)).toBe(false)
        expect(eventText(olderEvent.type === 'event' ? olderEvent.event as unknown as SessionEvent : undefined)).toContain('c1-child-task')
        expect(olderEvent.type === 'event' && (olderEvent.event.data as Record<string, any>).id).toBe(childMessageId)
        expect(JSON.stringify([...childRead.records, ...older.records]).includes('native child parent')).toBe(false)
        expect(typeof older.cursor).toBe('number')
        expect(typeof older.hasMore).toBe('boolean')
        const childPagesBeforeResolution = childPageRequests.length
        const childResolutionUnsupported = await client.resolvePrompt(child.id, parentPrompt.requestId)
        expect(childResolutionUnsupported).toMatchObject({
          kind: 'unsupported',
          code: 'NATIVE_PROMPT_RESOLUTION_SUBAGENT_UNSUPPORTED',
        })
        expect(childPageRequests.length, 'known child prompt resolution must dispatch no page').toBe(childPagesBeforeResolution)
        const childOpened = ok(await client.openSession(child.id), 'open child history owner')
        childHandles.push(childOpened)
        const childSibling = ok(await client.openSession(child.id), 'open sibling child history owner')
        childHandles.push(childSibling)
        const childSnapshot = ok(childOpened.snapshot(), 'child opening snapshot')
        expect(childSnapshot.sessionId).toBe(child.id)
        expect(childSnapshot.subagent).toEqual({
          parentSessionId: sessionId,
          childSessionId: child.id,
          mode: child.mode,
        })
        expect(childSnapshot.running).toBe(true)
        const childHistoryPage = ok(await childOpened.history({ maxMessages: 10 }), 'owned child history')
        expect(childHistoryPage.records.some(entry => entry.type === 'event' && entry.event.seq === seqOf(childUser))).toBe(true)
        const addressedOwnedPageAddress = childPageRequests.at(-1)?.address
        expect(addressedOwnedPageAddress).toEqual(childAddress)
        const childViews: Array<NativeResultLike<NativeSessionView>> = []
        const offChild = childOpened.subscribe(result => { childViews.push(result) })
        defined(await waitFor('public child opening baseline', () => childViews.at(-1),
          result => result?.kind === 'ok'
            && result.value.window.entries.some(entry => entry.type === 'event' && entry.event.seq === seqOf(childUser)),
          20_000), 'public child opening baseline')
        await childSibling.close()
        expect(childOpened.snapshot().kind).toBe('ok')
        offFirst()
        const notificationStart = mux!.rows().length
        writeFileSync(host.childReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const childImageCall = await scene.waitForSessionEvent(child.id, 0,
          event => event.type === 'tool/call' && event.data?.name === 'read_image',
          'child read_image tool/call', 30_000)
        const childImageResult = await scene.waitForSessionEvent(child.id, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === childImageCall.data?.callId,
          'child read_image tool/result', 30_000)
        expect(childImageResult.data?.message?.isError, JSON.stringify(childImageResult.data?.message)).not.toBe(true)
        const childImageContent = (childImageResult.data?.message?.content ?? []) as Record<string, any>[]
        const childImagePart = childImageContent.find(part => part.type === 'image' && part.attachment !== undefined)
        const childToolImage = childImagePart?.attachment as NativeImageAttachmentRef | undefined
        expect(childToolImage, JSON.stringify(childImageContent)).toBeDefined()
        assert(childToolImage !== undefined)
        expect(childToolImage.mediaType).toBe('image/png')
        expect(childToolImage.bytes).toBe(childPng.byteLength)
        const inactive = await waitFor('Native inactive child', () => snapshots.at(-1),
          result => result?.kind === 'ok' && result.value.descendants.some(entry => entry.kind === 'child' && entry.id === child.id && entry.activity === 'inactive'))
        const childEnd = await scene.waitForSessionEvent(child.id, 0,
          event => event.type === 'turn/end',
          'child turn/end')
        const childMessage = await scene.waitForSessionEvent(child.id, 0,
          event => event.type === 'assistant/message' && eventText(event).includes('child answer'),
          'child final assistant/message')
        const childHistory = durableEvents(scene, child.id)
        expect(childHistory.some(event => event.type === 'assistant/message'
          && textOf(event.data?.message?.content).includes('child answer'))).toBe(true)
        defined(await waitFor('normal child status notification', () =>
          mux!.rows().slice(notificationStart).find(row => {
            const endpoint = mux!.opens().find(open => open.socket === row.socket && open.streamId === row.streamId)?.endpoint
            return endpoint === '$events'
              && JSON.stringify(row.value).includes('api-session/status')
              && JSON.stringify(row.value).includes(child.id)
          }), row => row !== undefined, 20_000), 'normal child status notification')
        defined(await waitFor('public child live terminal append', () => childViews.at(-1),
          result => result?.kind === 'ok'
            && result.value.window.entries.some(entry => entry.type === 'event'
              && entry.event.type === 'assistant/message'
              && JSON.stringify(entry.event.data).includes('child answer')),
          20_000), 'public child live terminal append')
        offChild()
        await childOpened.close()
        const childStreamCount = fixtureHelpers.readC1WorkEvents(host.workloadRoot!)
          .filter(event => event.kind === 'child-stream-held').length
        const followOpensBeforeChildImage = mux.opens().filter(open => open.endpoint === 'session/follow').length
        const pagesBeforeChildImage = childPageRequests.length
        const childImageFetch = globalThis.fetch
        const childImageRequests: Array<{ readonly sessionId?: string }> = []
        globalThis.fetch = async (input, init) => {
          if (methodOf(init) === 'session/attachment' && typeof init?.body === 'string') {
            const envelope = JSON.parse(init.body) as {
              readonly payload?: { readonly args?: { readonly request?: { readonly sessionId?: string } } }
            }
            childImageRequests.push(envelope.payload?.args?.request ?? {})
          }
          return await childImageFetch(input, init)
        }
        let childStored: Awaited<ReturnType<NativeClient['readAttachment']>>
        try {
          childStored = await client.readAttachment(child.id, defined(childToolImage, 'child tool image'))
        } finally {
          globalThis.fetch = childImageFetch
        }
        const childImageRead = ok(childStored, 'root child tool image read')
        expect(childImageRead.attachment.attachmentId).toBe(childToolImage.attachmentId)
        expect(childImageRead.data.byteLength).toBe(childPng.byteLength)
        expect(digest(childImageRead.data)).toBe(digest(childPng))
        expect(childImageRequests).toHaveLength(1)
        expect(childImageRequests[0]?.sessionId).toBe(child.id)
        expect(childPageRequests.length, 'a child image read requests no history page').toBe(pagesBeforeChildImage)
        expect(mux.opens().filter(open => open.endpoint === 'session/follow').length,
          'a child image read opens no history follow').toBe(followOpensBeforeChildImage)
        const coldRead = ok(await client.readSession(child.id), 'cold public child read')
        expect(coldRead.records.some(entry => entry.type === 'event' && entry.event.seq === seqOf(childMessage))).toBe(true)
        expect(childPageRequests.at(-1)?.address).toEqual(childAddress)
        const childInfo = ok(await client.readSessionInfo(child.id), 'passive child header')
        expect(childInfo.sessionId).toBe(child.id)
        expect(childInfo.parentSessionId).toBe(sessionId)
        expect(childInfo.origin).toBe('subagent')
        expect(childInfo.delegationDepth).toBeGreaterThanOrEqual(1)
        expect(childInfo.isSeeded).toBe(false)
        const childHeaderOpen = defined(mux.opens().findLast(open => open.endpoint === 'session/follow'
          && (open.payload as any)?.args?.request?.address?.kind === 'subagent'
          && (open.payload as any)?.args?.request?.address?.childSessionId === child.id), 'child header follow open')
        expect((childHeaderOpen.payload as any)?.args?.request).toMatchObject({
          address: childAddress,
          activate: false,
        })
        const coldOpened = ok(await client.openSession(child.id), 'cold child history owner')
        childHandles.push(coldOpened)
        const coldSnapshot = ok(coldOpened.snapshot(), 'cold child snapshot')
        expect(coldSnapshot.running).toBe(false)
        expect(coldSnapshot.subagent).toEqual({
          parentSessionId: sessionId,
          childSessionId: child.id,
          mode: child.mode,
        })
        const coldHistoryPage = ok(await coldOpened.history(), 'cold owned child history')
        expect(coldHistoryPage.records.some(entry => entry.type === 'event' && entry.event.seq === seqOf(childMessage))).toBe(true)
        expect(childPageRequests.at(-1)?.address).toEqual(childAddress)
        await coldOpened.close()
        expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!)
          .filter(event => event.kind === 'child-stream-held').length,
        'cold child reads must not start a new child stream').toBe(childStreamCount)
        await waitForPromptTerminal(scene, sessionId, parentPrompt.requestId, 'child parent prompt')
        const activeJobOpen = defined(await waitFor('last active subagent Job stream', () => mux?.opens().filter(open => open.endpoint === 'job/list').at(-1),
          open => open !== undefined), 'last active subagent Job stream')
        // S3: save the final original-root capture before the reentrant close;
        // no settings write happens after this point until the fresh root.
        const finalSettings = ok(await client.readSubagentModelSettings(), 'final Settings snapshot before reentrant close')
        expect(finalSettings.effective).toEqual({ enabled: false, allowedModels: [] })
        const callbacksAtClose = snapshots.length
        const closing = session.close()
        expect(session.close()).toBe(closing)
        await closing
        await waitFor('Session close releases the last subagent Job stream', () => mux?.cancels().some(cancel =>
          cancel.endpoint === 'job/list' && cancel.socket === activeJobOpen.socket && cancel.streamId === activeJobOpen.streamId),
        cancelled => cancelled === true, 20_000)
        expect(snapshots.length, 'ordinary Session close must not emit a terminal observer callback').toBe(callbacksAtClose)
        expect(session.snapshot().kind).toBe('closed')
        expect(ok(client.status(), 'root status after subagent observer close').transport).toBe('connected')
        expect(ok(await client.listSessions(), 'root read after subagent observer close').some(row => row.sessionId === sessionId)).toBe(true)
        offSecond()
        offSecond()

        const followOpensBeforeReentry = mux!.opens().filter(open => open.endpoint === 'session/follow').length
        const reentrantSession = ok(await client.openSession(sessionId), 'reopen Session for observer close reentry')
        const reentrantViews: Array<NativeResultLike<NativeSubagentSnapshot>> = []
        let closeAdmitted = false
        let callbacksAtCloseAdmission = 0
        let reentrantClose: Promise<void> | undefined
        const statusA: Array<NativeResultLike<NativeClientStatus>> = []
        const statusB: Array<NativeResultLike<NativeClientStatus>> = []
        const offStatus = client.subscribeStatus(result => {
          statusA.push(result)
          if (closeAdmitted || result.kind !== 'ok' || result.value.transport === 'connected') return
          closeAdmitted = true
          reentrantClose = client!.close()
          callbacksAtCloseAdmission = reentrantViews.length
        })
        // A second live subscriber must never receive an outer captured
        // active status after A's synchronous close admitted the terminal.
        const offStatusB = client.subscribeStatus(result => { statusB.push(result) })
        expect(statusA[0]).toMatchObject({ kind: 'ok', value: { transport: 'connected' } })
        expect(statusB[0]).toMatchObject({ kind: 'ok', value: { transport: 'connected' } })
        const offReentrant = reentrantSession.observeSubagents(result => { reentrantViews.push(result) })
        defined(await waitFor('reentrant-close initial Subagent observation', () => reentrantViews.at(-1),
          result => result?.kind === 'ok'), 'reentrant-close initial Subagent observation')
        const reentrantFollow = defined(await waitFor('reentrant-close exact follow opening', () => {
          const freshOpens = mux?.opens().filter(open => open.endpoint === 'session/follow').slice(followOpensBeforeReentry) ?? []
          return freshOpens.at(-1)
        }, open => open !== undefined), 'reentrant-close exact follow opening')
        const reentrantChild = ok(await client.openSession(child.id), 'reopen child before held-page loss')
        childHandles.push(reentrantChild)
        holdChildPages = true
        const heldChildHistory = reentrantChild.history()
        await waitFor('held exact child page request', () => childPageGates.length, count => count > 0, 20_000)
        const beforeReentrantLoss = ok(client.status(), 'status before observer close reentry')
        const reentrantSocket = defined(mux.terminate(reentrantFollow.socket), 'observer close reentry exact socket')
        expect(reentrantSocket).toBe(reentrantFollow.socket)
        await waitFor('observer close reentry admitted from status loss', () => closeAdmitted,
          value => value, 20_000)
        holdChildPages = false
        for (const release of childPageGates.splice(0)) release()
        const staleChildHistory = await settleWithin(heldChildHistory, 'held child history settlement after generation loss', 30_000)
        expect(staleChildHistory.kind, `held child history: ${resultSummary(staleChildHistory)}`).not.toBe('ok')
        assert(reentrantClose !== undefined)
        await settleWithin(reentrantClose, 'observer close reentry settlement', 30_000)
        expect(reentrantViews.length, 'Subagent observer must stay silent after close admission').toBe(callbacksAtCloseAdmission)
        const closedTerminals = statusB.filter(result => result.kind === 'closed' && result.code === 'NATIVE_CLIENT_CLOSED')
        expect(closedTerminals, 'the second subscriber must receive exactly one closed terminal').toHaveLength(1)
        expect(statusB.filter(result => result.kind !== 'ok'), 'the closed terminal is the only non-ok status').toHaveLength(1)
        expect(statusB.at(-1), 'no captured active status may follow the closed terminal').toBe(closedTerminals[0])
        expect(statusB.filter(result => result.kind === 'ok' && result.value.transport === 'connected'),
          'the second subscriber observes exactly the real initial connected status').toHaveLength(1)
        expect(statusA.at(-1)).toBe(closedTerminals[0])
        const reentrantClosedStatus = ok(client.status(), 'observer close reentry closed status')
        expect(reentrantClosedStatus.transport).toBe('closed')
        expect(reentrantClosedStatus.sessionAccess).toBe('closed')
        expect(reentrantClosedStatus.pendingInteractions).toBe(0)
        expect(beforeReentrantLoss.transport).toBe('connected')
        offStatus()
        offStatusB()
        offReentrant()
        const freshClient = await attach(scene, host)
        let freshRediscovery: {
          readonly childId: string
          readonly records: number
          readonly imageBytes: number
          readonly staleImage: string
          readonly staleImageDispatches: number
          readonly ordinaryImageBytes: number
        } | undefined
        try {
          const freshStatus = ok(freshClient.status(), 'fresh root after child generation loss')
          expect(freshStatus.identity.scopeId).toBe(scene.scope.scopeId)
          expect(freshStatus.identity.instanceId).toBe(host.ready.localHost.instanceId)
          // The old root capture is foreign to this fresh root even though the
          // numeric revision is identical; zero mutate is dispatched.
          const freshSettings = ok(await freshClient.readSubagentModelSettings(), 'fresh root Settings read')
          expect(freshSettings.revision).toBe(finalSettings.revision)
          let foreignMutates = 0
          const foreignFetch = globalThis.fetch
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) === 'settings/mutate') foreignMutates += 1
            return await foreignFetch(input, init)
          }
          let foreign: Awaited<ReturnType<NativeClient['setSubagentModelSettings']>>
          try {
            foreign = await freshClient.setSubagentModelSettings({ expected: finalSettings.expected, enabled: false, allowedModels: [] })
          } finally {
            globalThis.fetch = foreignFetch
          }
          expect(foreign, resultSummary(foreign)).toMatchObject({ kind: 'rejected', code: 'NATIVE_SETTINGS_EXPECTED_FOREIGN' })
          expect(foreignMutates, 'a foreign-root capture dispatches no mutate').toBe(0)
          const freshSession = ok(await freshClient.openSession(sessionId), 'fresh parent open after child generation loss')
          const freshSnapshots: Array<NativeResultLike<NativeSubagentSnapshot>> = []
          const offFresh = freshSession.observeSubagents(result => { freshSnapshots.push(result) })
          const freshChild = defined(await waitFor('fresh child rediscovery', () => freshSnapshots.at(-1),
            result => result?.kind === 'ok'
              && result.value.descendants.some(entry => entry.kind === 'child' && entry.id === child.id),
            20_000), 'fresh child rediscovery')
          assert(freshChild.kind === 'ok')
          const freshRead = ok(await freshClient.readSession(child.id), 'fresh child read after generation loss')
          expect(freshRead.records.length).toBeGreaterThan(0)
          const freshImage = ok(await freshClient.readAttachment(child.id, defined(childToolImage, 'child tool image')),
            'fresh child image read after generation loss')
          expect(freshImage.data.byteLength).toBe(childPng.byteLength)
          expect(digest(freshImage.data)).toBe(digest(childPng))
          offFresh()
          await freshSession.close()

          const beforeFreshLoss = ok(freshClient.status(), 'fresh root status before child resource loss')
          defined(mux.terminate(), 'fresh child resource mux socket')
          await waitFor('fresh child resource generation replaced', () => freshClient.status(),
            result => result?.kind === 'ok' && result.value.transport === 'connected'
              && result.value.generationId !== beforeFreshLoss.generationId)
          // The old-generation capture stays stale; the new generation's own
          // capture may write the same current value through the official CAS.
          const afterGenerationSettings = ok(await freshClient.readSubagentModelSettings(), 'Settings read on replaced generation')
          expect(afterGenerationSettings.revision).toBe(freshSettings.revision)
          let staleMutates = 0
          const staleFetch = globalThis.fetch
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) === 'settings/mutate') staleMutates += 1
            return await staleFetch(input, init)
          }
          let stale: Awaited<ReturnType<NativeClient['setSubagentModelSettings']>>
          try {
            stale = await freshClient.setSubagentModelSettings({ expected: freshSettings.expected, enabled: false, allowedModels: [] })
          } finally {
            globalThis.fetch = staleFetch
          }
          expect(stale, resultSummary(stale)).toMatchObject({ kind: 'stale', code: 'NATIVE_GENERATION_STALE' })
          expect(staleMutates, 'an old-generation capture dispatches no mutate').toBe(0)
          const sameValue = await freshClient.setSubagentModelSettings({
            expected: afterGenerationSettings.expected,
            enabled: false,
            allowedModels: [],
          })
          expect(sameValue.kind, resultSummary(sameValue)).toBe('confirmed')
          assert(sameValue.kind === 'confirmed')
          expect(sameValue.value.effective).toEqual({ enabled: false, allowedModels: [] })
          pass('subagent-settings-root-generation', {
            oldRevision: finalSettings.revision,
            freshRevision: freshSettings.revision,
            foreignKind: foreign.kind,
            foreignDispatches: foreignMutates,
            staleKind: stale.kind,
            staleDispatches: staleMutates,
            sameValueKind: sameValue.kind,
            sameValueRevision: sameValue.value.revision,
          })
          const freshOldFetch = globalThis.fetch
          let staleImageDispatches = 0
          globalThis.fetch = async (input, init) => {
            if (methodOf(init) === 'session/attachment') staleImageDispatches += 1
            return await freshOldFetch(input, init)
          }
          let staleImage: Awaited<ReturnType<NativeClient['readAttachment']>>
          try {
            staleImage = await freshClient.readAttachment(child.id, defined(childToolImage, 'child tool image'))
          } finally {
            globalThis.fetch = freshOldFetch
          }
          expect(staleImage.kind, JSON.stringify(staleImage)).toBe('stale')
          expect(staleImage).not.toHaveProperty('value')
          expect(staleImageDispatches, 'an expired known child dispatches no resource read').toBe(0)
          const ordinaryImage = ok(await freshClient.readAttachment(sessionId, defined(childToolImage, 'child tool image')),
            'ordinary root image read after child resource loss')
          expect(digest(ordinaryImage.data)).toBe(digest(childPng))
          freshRediscovery = {
            childId: child.id,
            records: freshRead.records.length,
            imageBytes: freshImage.data.byteLength,
            staleImage: staleImage.kind,
            staleImageDispatches,
            ordinaryImageBytes: ordinaryImage.data.byteLength,
          }
        } finally {
          await freshClient.close()
        }
        pass('subagent', {
          sessionId,
          toolCallId: call.data?.callId,
          child,
          catalog,
          childEnd,
          childMessage,
          inactive,
          addressedRead: addressedRootPageAddress,
          addressedOwnedHistory: addressedOwnedPageAddress,
          childReadCursor: childRead.cursor,
          childReadHasMore: childRead.hasMore,
          childSeeded: false,
          olderChildPageSeq: olderEvent.type === 'event' ? olderEvent.event.seq : undefined,
          childStatusNotification: true,
          childImage: {
            callId: childImageCall.data?.callId,
            resultCallId: childImageResult.data?.message?.toolCallId,
            attachment: defined(childToolImage, 'child tool image'),
            storeBytes: childImageRead.data.byteLength,
            storeSha256: digest(childImageRead.data),
            expectedSha256: digest(childPng),
            requests: childImageRequests,
            pageDispatches: 0,
            followOpens: 0,
          },
          childPromptResolution: { kind: childResolutionUnsupported.kind, code: 'NATIVE_PROMPT_RESOLUTION_SUBAGENT_UNSUPPORTED', pageDispatches: 0 },
          coldRead: coldRead.records.length,
          coldHistory: coldHistoryPage.records.length,
          staleChildHistory: staleChildHistory.kind,
          freshRediscovery,
          closedWithObserver: true,
          statusBroadcast: {
            initialConnected: statusA[0]?.kind === 'ok' && statusA[0].value.transport === 'connected',
            secondSubscriberStatuses: statusB.map(result => result.kind === 'ok' ? result.value.transport : result.kind),
            closedTerminals: closedTerminals.length,
            noActiveStatusAfterTerminal: statusB.at(-1) === closedTerminals[0],
          },
          activeJobStreamId: activeJobOpen.streamId,
          reentrantCloseSilent: true,
          reentrantCloseStatus: reentrantClosedStatus,
        })
      } finally {
        globalThis.fetch = childOriginalFetch
        holdChildPages = false
        for (const release of childPageGates.splice(0)) release()
        await Promise.allSettled(childHandles.map(handle => handle.close()))
        try {
          mux?.releaseHeld()
          mux?.dispose()
        } finally {
          try {
            await client?.close()
          } finally {
            await scene.stopHost(host)
          }
        }
      }
    }

    evidence.completedAt = new Date().toISOString()
  } catch (error) {
    primary = error
    evidence.status = 'FAIL'
    evidence.error = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error)
    save()
    throw error
  } finally {
    if (previousEnv.HOME === undefined) delete process.env.HOME
    else process.env.HOME = previousEnv.HOME
    if (previousEnv.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousEnv.DSH_HOME
    if (previousEnv.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = previousEnv.SPLIT_PROCESS_DSH_ANCHOR
    if (previousEnv.SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK === undefined) delete process.env.SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK
    else process.env.SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK = previousEnv.SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'Native qualification and Scene cleanup both failed')
      throw cleanupError
    }
    if (primary === undefined) {
      evidence.status = 'PASS'
      save()
    }
  }
})

// The installed candidate proves one official prompt identity across dispatch,
// fences, and the real continuable-child route. It uses the existing child
// work fixture and real Host generations; no structural fake stands in for a
// Host catalog, prompt route or Turn.
test('qualifies Native prompt identity admission and continuable child delivery', { timeout: 900_000 }, async () => {
  const scene = await createSplitProcessScene()
  const previousEnv = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR,
  }
  const evidenceFile = join(evidenceDir, 'native-prompt-identity-evidence.json')
  const evidence: Record<string, any> = {
    startedAt: new Date().toISOString(),
    candidate: scene.candidate,
    scope: scene.scope,
    results: {} as Record<string, string>,
  }
  const save = (): void => {
    writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2), { mode: 0o600 })
  }
  const pass = (name: string, detail: unknown): void => {
    evidence.results[name] = 'PASS'
    evidence[name] = detail
    save()
  }

  type ObservedWireCall = {
    readonly order: number
    readonly phase: string
    readonly kind: 'session/prompt' | 'subagents/prompt' | 'subagents/interruptByUser' | 'session/cancel' | 'commands/execute' | 'upload'
    readonly target?: string
    readonly sessionId?: string
    readonly childSessionId?: string
    readonly requestId?: string
    readonly delivery?: string
    readonly content?: readonly Record<string, any>[]
    readonly line?: string
    readonly rawArgs?: string
  }
  const wireCalls: ObservedWireCall[] = []
  const fetchTraces: string[] = []
  const promptCallbackCounts = new Map<number, number>()
  const callbackTrackers = new Map<string, string[]>()
  let wireOrder = 0
  let wirePhase = 'live'
  const originalFetch = globalThis.fetch
  const targetOfArgs = (args: unknown): string | undefined => {
    if (typeof args === 'string') return args
    if (Array.isArray(args)) return typeof args[0] === 'string' ? args[0] : undefined
    if (typeof args !== 'object' || args === null) return undefined
    const record = args as Record<string, unknown>
    if (typeof record.childSessionId === 'string') return record.childSessionId
    if (typeof record.sessionId === 'string') return record.sessionId
    if (typeof record.agentId === 'string') return record.agentId
    return undefined
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost')
    const method = methodOf(init)
    if (fetchTraces.length < 120) fetchTraces.push(`${url.pathname}:${method ?? '-'}:${typeof init?.body}:${typeof init?.body === 'string' ? init.body.slice(0, 120) : ''}`)
    if (method === 'session/prompt' || method === 'subagents/prompt'
      || method === 'subagents/interruptByUser' || method === 'session/cancel'
      || method === 'commands/execute') {
      const envelope = typeof init?.body === 'string' ? JSON.parse(init.body) as { payload?: unknown } : undefined
      // Unary RPC bodies wrap the generated method arguments in
      // `payload.args`, and a single named parameter (`request`) is keyed by
      // its name. Mux stream frames use `payload.args` directly.
      let args: unknown = envelope?.payload
      for (let depth = 0; depth < 3 && args !== null && typeof args === 'object'; depth += 1) {
        const wrapper = args as Record<string, unknown>
        if ('args' in wrapper) { args = wrapper.args; continue }
        if ('request' in wrapper) { args = wrapper.request; continue }
        break
      }
      const record = typeof args === 'object' && args !== null && !Array.isArray(args) ? args as Record<string, any> : undefined
      const target = targetOfArgs(args)
      const kind = method as ObservedWireCall['kind']
      const order = wireOrder++
      const tracker = target === undefined ? undefined : callbackTrackers.get(`${kind}:${target}`)
      if (tracker !== undefined) promptCallbackCounts.set(order, tracker.length)
      wireCalls.push({
        order,
        phase: wirePhase,
        kind,
        ...target === undefined ? {} : { target },
        ...typeof record?.sessionId === 'string' ? { sessionId: record.sessionId } : {},
        ...typeof record?.childSessionId === 'string' ? { childSessionId: record.childSessionId } : {},
        requestId: requestIdOfPayload(args),
        ...typeof record?.delivery === 'string' ? { delivery: record.delivery } : {},
        ...Array.isArray(record?.content) ? { content: record.content as Record<string, any>[] } : {},
        ...typeof record?.line === 'string' ? { line: record.line } : {},
        ...args === undefined ? {} : { rawArgs: JSON.stringify(args) },
      })
    } else if (url.pathname === '/api/session/uploadFileBinary') {
      wireCalls.push({ order: wireOrder++, phase: wirePhase, kind: 'upload' })
    }
    return await originalFetch(input, init)
  }

  const promptCalls = (target: string): readonly ObservedWireCall[] => wireCalls.filter(call =>
    (call.kind === 'session/prompt' || call.kind === 'subagents/prompt') && call.target === target)
  const childCancelCalls = (): readonly ObservedWireCall[] => wireCalls.filter(call => call.kind === 'subagents/interruptByUser')
  const ordinaryCancelCalls = (): readonly ObservedWireCall[] => wireCalls.filter(call => call.kind === 'session/cancel')
  const uploadCalls = (): readonly ObservedWireCall[] => wireCalls.filter(call => call.kind === 'upload')
  const nativeClients: NativeClient[] = []
  const hosts: SplitProcessHostHandle[] = []
  let primary: unknown
  try {
    process.env.HOME = scene.installation.base.env.HOME
    process.env.DSH_HOME = scene.installation.dshHome
    process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
    const nativeEntry = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'native-client.mjs')
    expect(existsSync(nativeEntry), `installed Native entry is absent: ${nativeEntry}`).toBe(true)
    ;({ attachNativeClient } = await import(pathToFileURL(nativeEntry).href) as {
      attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
    })
    evidence.nativeEntry = nativeEntry
    save()

    const host = await scene.startHost({ scenario: 'child', holdChild: true })
    hosts.push(host)
    const marker = `ns4p-${Date.now()}-${process.pid}`
    const client = await attach(scene, host)
    nativeClients.push(client)
    const parent = await createSession(scene, client, 'ns4p-child')
    const { sessionId, session } = parent

    // I2a.1 — a callback throw is a typed pre-dispatch failure carrying the
    // minted id; no business request and no acceptance evidence exist.
    const throwIds: string[] = []
    let throwCalls = 0
    const dispatchesBeforeThrow = promptCalls(sessionId).length
    const usersBeforeThrow = durableEvents(scene, sessionId).filter(event => event.type === 'user/message').length
    const threw = await session.prompt({
      content: [{ type: 'text', text: `${marker}-callback-throw` }],
      onRequestId: requestId => {
        throwCalls += 1
        throwIds.push(requestId)
        throw undefined
      },
    })
    expect(threw.kind, resultSummary(threw)).toBe('not-dispatched')
    expect(threw).toMatchObject({ code: 'NATIVE_PROMPT_NOT_DISPATCHED', requestId: throwIds[0] })
    expect(throwCalls).toBe(1)
    expect(throwIds).toHaveLength(1)
    expect(typeof throwIds[0]).toBe('string')
    expect(throwIds[0]!.length).toBeGreaterThan(0)
    expect(promptCalls(sessionId).length, 'a throwing callback must dispatch no business prompt').toBe(dispatchesBeforeThrow)
    const usersAfterThrow = durableEvents(scene, sessionId).filter(event => event.type === 'user/message')
    expect(usersAfterThrow.length).toBe(usersBeforeThrow)
    expect(usersAfterThrow.some(event => event.data?.source?.rpcId === throwIds[0])).toBe(false)
    const throwSnapshot = session.snapshot()
    assert(throwSnapshot.kind === 'ok')
    expect(throwSnapshot.value.pendingSubmissions.some(entry => entry.requestId === throwIds[0])).toBe(false)

    // I2a.2 — a callback abort keeps the capture bound to the same code path
    // while a pre-aborted admission never mints an id or calls back.
    const abortController = new AbortController()
    const abortIds: string[] = []
    const dispatchesBeforeAbort = promptCalls(sessionId).length
    const aborted = await session.prompt({
      content: [{ type: 'text', text: `${marker}-callback-abort` }],
      signal: abortController.signal,
      onRequestId: requestId => {
        abortIds.push(requestId)
        abortController.abort(new Error('qualification: abort before dispatch'))
      },
    })
    expect(aborted).toMatchObject({ kind: 'not-dispatched', code: 'NATIVE_OPERATION_CANCELLED', requestId: abortIds[0] })
    expect(abortIds).toHaveLength(1)
    expect(promptCalls(sessionId).length, 'a callback abort must dispatch no business prompt').toBe(dispatchesBeforeAbort)
    expect(durableEvents(scene, sessionId).some(event =>
      event.type === 'user/message' && event.data?.source?.rpcId === abortIds[0])).toBe(false)
    const preAbort = new AbortController()
    preAbort.abort(new Error('qualification: pre-aborted admission'))
    let preAbortCalls = 0
    const preAborted = await session.prompt({
      content: [{ type: 'text', text: `${marker}-pre-aborted` }],
      signal: preAbort.signal,
      onRequestId: () => { preAbortCalls += 1 },
    })
    expect(preAborted).toMatchObject({ kind: 'not-dispatched', code: 'NATIVE_OPERATION_CANCELLED' })
    expect('requestId' in preAborted ? preAborted.requestId : undefined).toBe(undefined)
    expect(preAbortCalls, 'a pre-aborted admission never calls back').toBe(0)

    // I2a.3 — a callback close must drain through the existing handle
    // ownership: this handle closes, its sibling and the root stay usable.
    const closingHandle = ok(await client.openSession(sessionId), 'sibling parent handle for close reentry')
    let closeCallbackCalls = 0
    let closeRequestId: string | undefined
    let closeSettlement: Promise<void> | undefined
    const dispatchesBeforeClose = promptCalls(sessionId).length
    const closedPrompt = await closingHandle.prompt({
      content: [{ type: 'text', text: `${marker}-callback-close` }],
      onRequestId: requestId => {
        closeCallbackCalls += 1
        closeRequestId = requestId
        closeSettlement = closingHandle.close()
      },
    })
    expect(closedPrompt.kind, resultSummary(closedPrompt)).toBe('closed')
    expect(closedPrompt).toMatchObject({ code: 'NATIVE_SESSION_CLOSED', requestId: closeRequestId })
    expect(closeCallbackCalls).toBe(1)
    expect(promptCalls(sessionId).length, 'a callback close must dispatch no business prompt').toBe(dispatchesBeforeClose)
    assert(closeSettlement !== undefined)
    await settleWithin(closeSettlement, 'callback Session close settlement', 60_000)
    expect(closingHandle.snapshot().kind).toBe('closed')
    expect(ok(client.status(), 'root status after callback Session close').transport).toBe('connected')
    const siblingAlive = await session.rename(`${marker}-sibling-alive`)
    expect(siblingAlive.kind, resultSummary(siblingAlive)).toBe('committed')
    pass('fences', {
      callbackThrow: { result: threw.kind, code: threw.kind === 'not-dispatched' ? threw.code : undefined, requestId: throwIds[0], dispatches: 0 },
      callbackAbort: { result: aborted.kind, code: aborted.kind === 'not-dispatched' ? aborted.code : undefined, requestId: abortIds[0], dispatches: 0 },
      preAborted: { result: preAborted.kind, callbacks: preAbortCalls, requestId: 'absent' },
      callbackClose: { result: closedPrompt.kind, code: closedPrompt.kind === 'closed' ? closedPrompt.code : undefined, requestId: closeRequestId, dispatches: 0 },
      siblingAlive: siblingAlive.kind,
    })

    // I2b.1 — one real parent prompt mints the id before the actual
    // session/prompt wire call and starts a real continuable child.
    const subagentViews: Array<NativeResultLike<NativeSubagentSnapshot>> = []
    const offSubagents = session.observeSubagents(result => { subagentViews.push(result) })
    defined(await waitFor('initial child observation', () => subagentViews.at(-1),
      result => result?.kind === 'ok'), 'initial child observation')
    const parentCallbackIds: string[] = []
    callbackTrackers.set(`session/prompt:${sessionId}`, parentCallbackIds)
    const parentPrompt = accepted(await session.prompt({
      content: [{ type: 'text', text: `${marker}-parent` }],
      onRequestId: requestId => { parentCallbackIds.push(requestId) },
    }), 'parent prompt that starts the continuable child')
    const parentWire = defined(promptCalls(sessionId).find(call => call.requestId === parentPrompt.requestId), 'parent session/prompt wire')
    expect(parentCallbackIds).toEqual([parentPrompt.requestId])
    expect(parentWire.target).toBe(sessionId)
    expect(promptCallbackCounts.get(parentWire.order), 'the parent callback ran before its business prompt').toBe(1)
    const childView = defined(await waitFor('running continuable child', () => subagentViews.at(-1),
      result => result?.kind === 'ok'
        && result.value.descendants.some(entry => entry.kind === 'child' && entry.activity === 'running')), 'running continuable child')
    assert(childView.kind === 'ok')
    const child = childView.value.descendants.find(entry => entry.kind === 'child' && entry.activity === 'running')!
    assert(child.kind === 'child')
    expect(child.parentId).toBe(sessionId)
    expect(child.id).not.toBe(sessionId)
    expect(child.mode).toBe('continuable')
    const catalog = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'subagent/catalog' && event.data?.childId === child.id,
      'subagent/catalog child identity')
    expect(catalog.data?.mode).toBe('continuable')
    const heldChild = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'child-stream-held' && event.sessionId === child.id,
      'child initial stream held')
    expect(heldChild.sessionId).toBe(child.id)
    const childInitialUser = await scene.waitForSessionEvent(child.id, 0,
      event => event.type === 'user/message' && eventText(event).includes('c1-child-task'),
      'child initial durable user/message')
    const childInitialTurn = Number(nearestTurnStart(durableEvents(scene, child.id), childInitialUser).data?.turn)
    expect(Number.isSafeInteger(childInitialTurn)).toBe(true)

    // I2b.2 — a known child refuses the whole ordered input before any
    // upload, mint, callback or business dispatch.
    const childHandle = ok(await client.openSession(child.id), 'open continuable child')
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#3060a0' } }).png().toBuffer()
    const uploadsBeforeChildFile = uploadCalls().length
    const dispatchesBeforeChildFile = promptCalls(child.id).length
    let childFileCallbacks = 0
    const childFile = await childHandle.prompt({
      content: [
        { type: 'text', text: `${marker}-child-file` },
        { type: 'image', mediaType: 'image/png', bytes: png, name: 'ns4p-child.png' },
        { type: 'file', name: 'ns4p-child.txt', bytes: Buffer.from('ns4p child file\n', 'utf8') },
      ],
      onRequestId: () => { childFileCallbacks += 1 },
    })
    expect(childFile, resultSummary(childFile)).toMatchObject({ kind: 'unsupported', code: 'NATIVE_PROMPT_SUBAGENT_FILE_UNSUPPORTED' })
    expect('requestId' in childFile ? childFile.requestId : undefined).toBe(undefined)
    expect(childFileCallbacks, 'a refused child file input never calls back').toBe(0)
    expect(uploadCalls().length, 'a known child file must never reach the upload route').toBe(uploadsBeforeChildFile)
    expect(promptCalls(child.id).length, 'a known child file must never reach a prompt route').toBe(dispatchesBeforeChildFile)

    // A file-bearing command on the same known child is refused at the same
    // pre-staging boundary: no upload and no commands/execute dispatch.
    const commandDispatchesBeforeChildFile = wireCalls.filter(call => call.kind === 'commands/execute').length
    const childCommandFile = await childHandle.command({
      line: `/files inspect ${marker}-child-command`,
      attachments: [
        { type: 'image', mediaType: 'image/png', bytes: png, name: 'ns4p-child-command.png' },
        { type: 'file', name: 'ns4p-child-command.txt', bytes: Buffer.from('ns4p child command file\n', 'utf8') },
      ],
    })
    expect(childCommandFile, resultSummary(childCommandFile)).toMatchObject({
      kind: 'unsupported',
      code: 'NATIVE_COMMAND_SUBAGENT_FILE_UNSUPPORTED',
    })
    expect(uploadCalls().length, 'a known child command file must never reach the upload route').toBe(uploadsBeforeChildFile)
    expect(wireCalls.filter(call => call.kind === 'commands/execute').length,
      'a known child command file must never reach a command dispatch').toBe(commandDispatchesBeforeChildFile)

    // I2b.3 — ordered text/image/text reaches the official child route with
    // the callback id equal to the wire id, and the queue response is not a
    // Turn terminal.
    const childCallbackIds: string[] = []
    callbackTrackers.set(`subagents/prompt:${child.id}`, childCallbackIds)
    const childQueue = accepted(await childHandle.prompt({
      content: [
        { type: 'text', text: `${marker}-child-A` },
        { type: 'image', mediaType: 'image/png', bytes: png, name: 'ns4p-child.png' },
        { type: 'text', text: `${marker}-child-B` },
      ],
      mode: 'queue',
      onRequestId: requestId => { childCallbackIds.push(requestId) },
    }), 'child queue prompt')
    expect(childCallbackIds).toEqual([childQueue.requestId])
    const childWire = defined(promptCalls(child.id).find(call => call.kind === 'subagents/prompt' && call.requestId === childQueue.requestId), 'child subagents/prompt wire')
    expect(childWire.childSessionId).toBe(child.id)
    expect(childWire.delivery).toBe('queue')
    expect(promptCallbackCounts.get(childWire.order), 'the child callback ran before its business prompt').toBe(1)
    const wireTypes = (childWire.content ?? []).map(part => part.type)
    expect(wireTypes).toEqual(['text', 'image', 'text'])
    const wireTexts = (childWire.content ?? []).filter(part => part.type === 'text').map(part => part.text)
    expect(wireTexts).toEqual([`${marker}-child-A`, `${marker}-child-B`])
    const wireImage = (childWire.content ?? []).find(part => part.type === 'image')
    expect(wireImage?.mediaType).toBe('image/png')
    expect(wireImage?.data).toBe(png.toString('base64'))

    // I2b.4 — the still-held initial Turn is interrupted through the official
    // child cancel route; keepInbox preserves the queued continuation, which
    // reaches the real model and completes with the callback id.
    const childCancelsBefore = childCancelCalls().length
    const ordinaryCancelsBefore = ordinaryCancelCalls().length
    acceptedVoid(await childHandle.cancel(), 'child cancel')
    const childCancelWires = childCancelCalls().slice(childCancelsBefore)
    expect(childCancelWires, 'the child cancel must use exactly one official child interrupt').toHaveLength(1)
    expect(childCancelWires[0]!.target).toBe(child.id)
    expect(childCancelWires[0]!.rawArgs).toContain(child.id)
    expect(ordinaryCancelCalls().length, 'a child cancel must not use the ordinary Session cancel route').toBe(ordinaryCancelsBefore)
    const childEnd = await scene.waitForSessionEvent(child.id, 0,
      event => event.type === 'turn/end' && event.data?.turn === childInitialTurn,
      'cancelled child initial turn/end')
    expect(childEnd.data?.reason?.kind, 'the cancelled initial child Turn must end aborted').toBe('aborted')
    expect(childEnd.data?.reason?.reason?.kind).toBe('user')
    // The official keepInbox contract PARKS queued work after an aborted
    // turn; the next waking send claims the preserved message. This wake is a
    // real additional prompt, not a replay of the preserved one.
    writeFileSync(host.childReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
    const wakePrompt = accepted(await childHandle.prompt({
      content: [{ type: 'text', text: `${marker}-child-wake` }],
    }), 'child wake prompt after preserved continuation')
    const continuationHeld = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'child-stream-held' && event.sessionId === child.id
        && typeof event.userText === 'string' && event.userText.includes(`${marker}-child-A`),
      'queued child continuation reached the real provider hold')
    expect(continuationHeld.userText).toContain(`${marker}-child-B`)
    const continuation = await scene.waitForSessionEvent(child.id, 0,
      event => event.type === 'user/message' && event.data?.source?.rpcId === childQueue.requestId,
      'queued child continuation durable user/message')
    const continuationContent = (continuation.data?.content ?? []) as Record<string, any>[]
    expect(continuationContent.map(part => part.type)).toEqual(['text', 'image', 'text'])
    expect(continuationContent.filter(part => part.type === 'text').map(part => part.text))
      .toEqual([`${marker}-child-A`, `${marker}-child-B`])
    const continuationImage = continuationContent.find(part => part.type === 'image')?.attachment as NativeImageAttachmentRef
    expect(continuationImage).toBeDefined()
    expect(continuationImage.mediaType).toBe('image/png')
    expect(continuationImage.bytes).toBe(png.byteLength)
    const continuationTerminal = await waitForPromptTerminal(scene, child.id, childQueue.requestId, 'queued child continuation')
    const continuationAssistant = defined(await waitFor('child continuation assistant inside its Turn', () =>
      durableEvents(scene, child.id).find(event =>
        event.type === 'assistant/message'
        && seqOf(event) > Number(continuationTerminal.turnStartSeq)
        && seqOf(event) < Number(continuationTerminal.turnEndSeq)
        && eventText(event).includes('child answer')), value => value !== undefined), 'child continuation assistant inside its Turn')
    const wakeTerminal = await waitForPromptTerminal(scene, child.id, wakePrompt.requestId, 'child wake prompt')
    expect(Number(wakeTerminal.turnStartSeq)).toBeGreaterThanOrEqual(Number(continuationTerminal.turnStartSeq))
    const promptEvidencePath = scene.installation.base.env.SPLIT_PROCESS_PROMPT_EVIDENCE
    const modelRow = await waitFor('child continuation model evidence', () => {
      if (!existsSync(promptEvidencePath)) return undefined
      const text = readFileSync(promptEvidencePath, 'utf8')
      if (!text.endsWith('\n')) return undefined
      return text.slice(0, -1).split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, any>)
        .filter(row => row.userImages?.some((entry: Record<string, any>) => entry.attachmentId === continuationImage.attachmentId))
        .find(row => row.userTexts?.some((entry: string) => entry.includes(`${marker}-child-A`) && entry.includes(`${marker}-child-B`)))
    }, row => row !== undefined)
    const modelEvidence = defined(modelRow, 'child continuation model evidence')
    expect(modelEvidence.userImages).toContainEqual(expect.objectContaining({
      attachmentId: continuationImage.attachmentId,
      mediaType: 'image/png',
      bytes: png.byteLength,
    }))
    const parentTerminal = await waitForPromptTerminal(scene, sessionId, parentPrompt.requestId, 'parent prompt that started the child')
    expect(ordinaryCancelCalls().length, 'the parent Turn must never be cancelled').toBe(ordinaryCancelsBefore)
    pass('child-admission', {
      parentSessionId: sessionId,
      child: { id: child.id, mode: child.mode, parentId: child.parentId },
      parent: { requestId: parentPrompt.requestId, callbackBeforeWire: promptCallbackCounts.get(parentWire.order) === 1, terminal: parentTerminal },
      childFile: { result: childFile.kind, code: childFile.kind === 'unsupported' ? childFile.code : undefined, callbacks: childFileCallbacks, uploads: 0, dispatches: 0 },
      childCommandFile: {
        result: childCommandFile.kind,
        code: childCommandFile.kind === 'unsupported' ? childCommandFile.code : undefined,
        uploads: 0,
        dispatches: 0,
      },
      childQueue: {
        requestId: childQueue.requestId,
        delivery: childWire.delivery,
        contentTypes: wireTypes,
        callbackBeforeWire: promptCallbackCounts.get(childWire.order) === 1,
      },
      childCancel: { accepted: true, wireTarget: childCancelWires[0]!.target },
      initialTurn: { turn: childInitialTurn, terminal: childEnd.data?.reason?.kind, cause: childEnd.data?.reason?.reason?.kind },
      continuation: {
        turn: continuationTerminal.turn,
        userSeq: continuationTerminal.userSeq,
        messageId: continuationTerminal.messageId,
        assistantSeq: seqOf(continuationAssistant),
        terminalSeqs: [continuationTerminal.turnStartSeq, continuationTerminal.turnEndSeq],
        preservedAfterCancel: true,
        wakeRequestId: wakePrompt.requestId,
        wakeTurn: wakeTerminal.turn,
        image: { attachmentId: continuationImage.attachmentId, mediaType: continuationImage.mediaType, bytes: continuationImage.bytes },
        modelRow: { userImages: modelEvidence.userImages.length, markerMatched: true },
      },
    })

    // I2d — a callback root close fences the prompt, settles through the
    // existing Client cleanup and leaves the same Host attachable.
    const rootCloseCallbackIds: string[] = []
    let rootCloseSettlement: Promise<void> | undefined
    const dispatchesBeforeRootClose = promptCalls(sessionId).length
    const rootClosed = await session.prompt({
      content: [{ type: 'text', text: `${marker}-callback-root-close` }],
      onRequestId: requestId => {
        rootCloseCallbackIds.push(requestId)
        rootCloseSettlement = client.close()
      },
    })
    expect(rootClosed.kind, resultSummary(rootClosed)).toBe('closed')
    expect(rootClosed).toMatchObject({ code: 'NATIVE_CLIENT_CLOSED', requestId: rootCloseCallbackIds[0] })
    expect(rootCloseCallbackIds).toHaveLength(1)
    expect(promptCalls(sessionId).length, 'a callback root close must dispatch no business prompt').toBe(dispatchesBeforeRootClose)
    assert(rootCloseSettlement !== undefined)
    await settleWithin(rootCloseSettlement, 'callback root close settlement', 60_000)
    expect(session.snapshot().kind).toBe('closed')
    expect(ok(client.status(), 'closed root status').transport).toBe('closed')
    const oldRead = await session.history()
    expect(oldRead.kind, 'an old aggregate never revives after root close').toBe('closed')
    const freshClient = await attach(scene, host)
    nativeClients.push(freshClient)
    let freshFacts: Record<string, unknown>
    try {
      const freshStatus = ok(freshClient.status(), 'fresh root on the same Host')
      expect(freshStatus.identity.scopeId).toBe(scene.scope.scopeId)
      expect(freshStatus.identity.instanceId).toBe(host.ready.localHost.instanceId)
      const freshRoster = ok(await freshClient.listSessions(), 'fresh roster on the same Host')
      expect(freshRoster.some(row => row.sessionId === sessionId)).toBe(true)
      expect(freshRoster.some(row => row.sessionId === child.id)).toBe(true)
      const freshParent = ok(await freshClient.openSession(sessionId), 'fresh parent open on the same Host')
      const freshViews: Array<NativeResultLike<NativeSubagentSnapshot>> = []
      const offFresh = freshParent.observeSubagents(result => { freshViews.push(result) })
      defined(await waitFor('fresh child rediscovery on the same Host', () => freshViews.at(-1),
        result => result?.kind === 'ok'
          && result.value.descendants.some(entry => entry.kind === 'child' && entry.id === child.id),
        30_000), 'fresh child rediscovery on the same Host')
      offFresh()
      await freshParent.close()
      const freshChildInfo = ok(await freshClient.readSessionInfo(child.id), 'fresh passive child header on the same Host')
      expect(freshChildInfo.parentSessionId).toBe(sessionId)
      freshFacts = {
        instanceId: freshStatus.identity.instanceId,
        roster: { parent: true, child: true },
        childParent: freshChildInfo.parentSessionId,
        oldAggregate: oldRead.kind,
      }
    } finally {
      await freshClient.close()
    }
    pass('root-close-reentry', {
      result: rootClosed.kind,
      requestId: rootCloseCallbackIds[0],
      dispatches: 0,
      fresh: freshFacts,
    })

    // I2c — a genuinely new Host generation cannot continue the persisted
    // child without its live tree root: the real Host refuses the delivery
    // while the callback still reports the minted id.
    await scene.stopHost(host)
    const coldHost = await scene.startHost({ scenario: 'child', holdChild: true })
    hosts.push(coldHost)
    wirePhase = 'cold'
    const coldClient = await attach(scene, coldHost)
    nativeClients.push(coldClient)
    try {
      const coldStatus = ok(coldClient.status(), 'cold Host status')
      expect(coldStatus.identity.scopeId).toBe(scene.scope.scopeId)
      expect(coldStatus.identity.instanceId).toBe(coldHost.ready.localHost.instanceId)
      expect(coldStatus.identity.instanceId).not.toBe(host.ready.localHost.instanceId)
      const coldRoster = ok(await coldClient.listSessions(), 'cold Host roster')
      const coldParentRow = defined(coldRoster.find(row => row.sessionId === sessionId), 'cold Host persisted parent row')
      expect(coldParentRow.agentAvailable, 'the persisted parent must be cold on the new Host').toBe(false)
      ok(await coldClient.readSession(sessionId, { maxMessages: 1 }), 'passive cold parent catalog read')
      let coldChildOpen = await coldClient.openSession(child.id)
      if (coldChildOpen.kind !== 'ok') {
        ok(await coldClient.readSessionInfo(child.id), 'passive cold child header read')
        coldChildOpen = await coldClient.openSession(child.id)
      }
      const coldChild = ok(coldChildOpen, 'exact cold child open')
      try {
        const coldCallbackIds: string[] = []
        const coldMarker = `${marker}-cold-refusal`
        const coldDispatchesBefore = promptCalls(child.id).length
        const coldPrompt = await coldChild.prompt({
          content: [{ type: 'text', text: coldMarker }],
          onRequestId: requestId => { coldCallbackIds.push(requestId) },
        })
        expect(coldCallbackIds, 'the cold refusal still reports the minted id').toHaveLength(1)
        expect(coldPrompt.kind, resultSummary(coldPrompt)).toBe('rejected')
        expect(coldPrompt).toMatchObject({ code: 'subagent/delivery-unavailable', requestId: coldCallbackIds[0] })
        const coldWires = promptCalls(child.id).slice(coldDispatchesBefore)
        expect(coldWires, 'the cold child prompt reaches the official child route exactly once').toHaveLength(1)
        expect(coldWires[0]!.kind).toBe('subagents/prompt')
        expect(coldWires[0]!.requestId).toBe(coldCallbackIds[0])
        expect(coldWires[0]!.target).toBe(child.id)
        const coldUsers = durableEvents(scene, child.id)
        expect(coldUsers.some(event => event.type === 'user/message'
          && (event.data?.source?.rpcId === coldCallbackIds[0] || eventText(event).includes(coldMarker))),
        'a refused cold delivery leaves no durable user acceptance').toBe(false)
        const coldRosterAfter = ok(await coldClient.listSessions(), 'cold Host roster after refusal')
        expect(defined(coldRosterAfter.find(row => row.sessionId === sessionId), 'cold parent row after refusal').agentAvailable).toBe(false)
        pass('cold-refusal', {
          requestId: coldCallbackIds[0],
          result: coldPrompt.kind,
          code: coldPrompt.kind === 'rejected' ? coldPrompt.code : undefined,
          wire: { kind: coldWires[0]!.kind, target: coldWires[0]!.target, delivery: coldWires[0]!.delivery },
          parentCold: true,
          durableUser: false,
        })
      } finally {
        await coldChild.close()
      }
    } finally {
      await coldClient.close()
    }
    evidence.completedAt = new Date().toISOString()
  } catch (error) {
    primary = error
    evidence.status = 'FAIL'
    evidence.error = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error)
    evidence.fetchTraces = fetchTraces
    evidence.wireCalls = wireCalls.slice(0, 40)
    save()
    throw error
  } finally {
    globalThis.fetch = originalFetch
    const cleanupErrors: unknown[] = []
    for (const client of [...nativeClients].reverse()) {
      try { await client.close() } catch (error) { cleanupErrors.push(error) }
    }
    for (const host of hosts) {
      if (host.exited) continue
      try { await scene.stopHost(host) } catch (error) { cleanupErrors.push(error) }
    }
    if (previousEnv.HOME === undefined) delete process.env.HOME
    else process.env.HOME = previousEnv.HOME
    if (previousEnv.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousEnv.DSH_HOME
    if (previousEnv.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = previousEnv.SPLIT_PROCESS_DSH_ANCHOR
    try {
      await scene.dispose()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length > 0) {
      if (primary !== undefined) {
        throw new AggregateError([primary, ...cleanupErrors], 'Native prompt identity qualification and Scene cleanup both failed')
      }
      evidence.status = 'FAIL'
      evidence.cleanupErrors = cleanupErrors.map(error => error instanceof Error ? error.message : String(error))
      save()
      throw cleanupErrors[0]
    }
    if (primary === undefined) {
      evidence.status = 'PASS'
      save()
    }
  }
})

test('qualifies Native command attachment staging and settlement', { timeout: 600_000 }, async () => {
  const scene = await createSplitProcessScene()
  const previousEnv = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR,
  }
  const evidenceFile = join(evidenceDir, 'native-command-attachment-evidence.json')
  const evidence: Record<string, any> = {
    startedAt: new Date().toISOString(),
    candidate: scene.candidate,
    scope: scene.scope,
    results: {} as Record<string, string>,
  }
  const save = (): void => {
    writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2), { mode: 0o600 })
  }
  const pass = (name: string, detail: unknown): void => {
    evidence.results[name] = 'PASS'
    evidence[name] = detail
    save()
  }

  type ObservedCall = {
    readonly order: number
    readonly dispatch?: number
    readonly kind: 'commands/execute' | 'commands/list' | 'session/prompt' | 'upload'
    readonly line?: string
    readonly target?: string
    readonly submittedAttachments?: readonly Record<string, any>[]
    readonly receipt?: {
      readonly receiptId?: string
      readonly attachmentId?: string
      readonly name?: string
      readonly bytes?: number
    }
  }
  const observedCalls: ObservedCall[] = []
  let callOrder = 0
  let uploadDispatches = 0
  let triggerOnUploadResponse: ((payload: Record<string, any>) => void) | undefined
  let interceptCommandResponse: ((line: string, response: Response) => Promise<Response> | Response) | undefined
  const originalFetch = globalThis.fetch
  const decodeArgs = (init: RequestInit | undefined): Record<string, any> | undefined => {
    if (typeof init?.body !== 'string') return undefined
    const envelope = JSON.parse(init.body) as Record<string, any>
    let args: unknown = envelope.payload
    for (let depth = 0; depth < 3 && args !== null && typeof args === 'object'; depth += 1) {
      const wrapper = args as Record<string, unknown>
      if ('args' in wrapper) { args = wrapper.args; continue }
      if ('request' in wrapper) { args = wrapper.request; continue }
      break
    }
    return typeof args === 'object' && args !== null && !Array.isArray(args) ? args as Record<string, any> : undefined
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost')
    const method = methodOf(init)
    if (method === 'commands/execute' || method === 'commands/list' || method === 'session/prompt') {
      const args = decodeArgs(init)
      observedCalls.push({
        order: callOrder++,
        kind: method as ObservedCall['kind'],
        ...typeof args?.line === 'string' ? { line: args.line } : {},
        ...typeof args?.agentId === 'string' ? { target: args.agentId } : {},
        ...Array.isArray(args?.submittedAttachments)
          ? { submittedAttachments: args.submittedAttachments as Record<string, any>[] }
          : {},
      })
      const response = await originalFetch(input, init)
      if (method === 'commands/execute' && interceptCommandResponse !== undefined) {
        return await interceptCommandResponse(typeof args?.line === 'string' ? args.line : '', response)
      }
      return response
    }
    if (url.pathname === '/api/session/uploadFileBinary') {
      // Count the request at entry so a zero-dispatch negative control cannot
      // be satisfied by an aborted/failed response that never reached parsing.
      const order = callOrder++
      const dispatch = uploadDispatches++
      const response = await originalFetch(input, init)
      // Clone the REAL binary response and read the actual receipt envelope;
      // the wire request itself is never modified.
      const payload = await response.clone().json() as Record<string, any>
      observedCalls.push({
        order,
        dispatch,
        kind: 'upload',
        receipt: {
          ...typeof payload?.value?.receiptId === 'string' ? { receiptId: payload.value.receiptId } : {},
          ...typeof payload?.value?.file?.attachmentId === 'string' ? { attachmentId: payload.value.file.attachmentId } : {},
          ...typeof payload?.value?.file?.name === 'string' ? { name: payload.value.file.name } : {},
          ...typeof payload?.value?.file?.bytes === 'number' ? { bytes: payload.value.file.bytes } : {},
        },
      })
      triggerOnUploadResponse?.(payload)
      return response
    }
    return await originalFetch(input, init)
  }
  const commandExecutions = (marker: string): readonly ObservedCall[] => observedCalls.filter(call =>
    call.kind === 'commands/execute' && call.line !== undefined && call.line.includes(marker))
  const uploads = (): readonly ObservedCall[] => observedCalls.filter(call => call.kind === 'upload')
  const promptDispatches = (): readonly ObservedCall[] => observedCalls.filter(call => call.kind === 'session/prompt')
  const nativeClients: NativeClient[] = []
  const hosts: SplitProcessHostHandle[] = []
  let primary: unknown
  try {
    process.env.HOME = scene.installation.base.env.HOME
    process.env.DSH_HOME = scene.installation.dshHome
    process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
    const nativeEntry = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'native-client.mjs')
    expect(existsSync(nativeEntry), `installed Native entry is absent: ${nativeEntry}`).toBe(true)
    ;({ attachNativeClient } = await import(pathToFileURL(nativeEntry).href) as {
      attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
    })
    evidence.nativeEntry = nativeEntry
    save()

    const host = await scene.startHost({ scenario: 'host-command-attachments' })
    hosts.push(host)
    const seeded = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'cfr-host-session-created' && event.sessionId === 'command-attachments-session',
      'command attachment Host seeded Session')
    expect(seeded.sessionId).toBe('command-attachments-session')
    const sessionId = String(seeded.sessionId)
    const client = await attach(scene, host)
    nativeClients.push(client)
    const seededRow = defined(await waitFor('seeded Session roster visibility', async () => {
      const rows = ok(await client.listSessions(), 'seeded Session roster')
      return rows.find(row => row.sessionId === sessionId)
    }, row => row !== undefined), 'seeded Session roster row')
    expect(seededRow.agentAvailable, 'the seeded fixture Session is live').toBe(true)
    const session = ok(await client.openSession(sessionId), 'open seeded command attachment Session')

    // A. Ordered mixed image/file command reaches the real Host handler, the
    // durable attachment Store and the real command lifecycle exactly once.
    const mixedMarker = `native-command-mixed-${Date.now()}-${process.pid}`
    const imageInput = { type: 'image', mediaType: 'image/png', bytes: PNG_1X1_BYTES, name: 'native-command.png' } as const
    const fileABytes = Buffer.from('native command file A payload\n', 'utf8')
    const fileBPayload = Buffer.from('native command file B payload\n', 'utf8')
    const fileBBacking = Buffer.from(`view:${fileBPayload.toString('utf8')}:tail`, 'utf8')
    const fileBBytes = new Uint8Array(fileBBacking.buffer, fileBBacking.byteOffset + 'view:'.length, fileBPayload.byteLength)
    expect(Buffer.from(fileBBytes).equals(fileBPayload), 'the second file input is a real typed-array view').toBe(true)
    const mixedInput: NativeCommandAttachment[] = [
      imageInput,
      { type: 'file', name: 'native-command-a.txt', bytes: fileABytes },
      imageInput,
      { type: 'file', name: 'native-command-b.txt', bytes: fileBBytes },
    ]
    const laterFileDescriptor = mixedInput[3] as { type: 'file'; name: string; bytes: Uint8Array }
    const mutatedFileBytes = Buffer.from('mutated descriptor bytes\n', 'utf8')
    let mixedUploadResponses = 0
    triggerOnUploadResponse = () => {
      mixedUploadResponses += 1
      if (mixedUploadResponses === 1) {
        // The input was captured synchronously when command() was called; a
        // descriptor mutated while the FIRST upload is in flight must not
        // change the later file's name or bytes reference.
        laterFileDescriptor.name = 'mutated-descriptor-name.txt'
        laterFileDescriptor.bytes = mutatedFileBytes
      }
    }
    const uploadsBeforeMixed = uploadDispatches
    const pendingMixed = session.command({
      line: `/files inspect ${mixedMarker}`,
      attachments: mixedInput,
    })
    // Replacing a later input slot after the call returns must not change the
    // already-captured ordered descriptors either.
    mixedInput[3] = { type: 'file', name: 'mutated-slot-name.txt', bytes: mutatedFileBytes }
    const mixed = await pendingMixed
    triggerOnUploadResponse = undefined
    expect(mixed.kind, resultSummary(mixed)).toBe('completed')
    assert(mixed.kind === 'completed')
    expect(mixed.result).toMatchObject({ kind: 'success', text: 'file verified' })
    const mixedInvocation = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'cfr-command-invocation'
        && typeof event.args === 'string' && event.args.includes(mixedMarker),
      'ordered mixed command Host invocation')
    expect(uploadDispatches - uploadsBeforeMixed, 'each input file dispatches exactly one real upload').toBe(2)
    expect(mixedUploadResponses, 'both real uploads completed before the command dispatch').toBe(2)
    expect(laterFileDescriptor.name, 'the control really mutated the caller descriptor').toBe('mutated-descriptor-name.txt')
    expect(mixedInvocation.sessionId).toBe(sessionId)
    expect(mixedInvocation.commandId).toBe(mixed.commandId)
    expect(String(mixedInvocation.args)).toContain('inspect')
    const mixedAttachments = mixedInvocation.attachments as Record<string, any>[]
    expect(mixedAttachments.map(entry => entry.type)).toEqual(['image', 'file', 'image', 'file'])
    expect(mixedAttachments[0]!.attachmentId).toBe(mixedAttachments[2]!.attachmentId)
    expect(typeof mixedAttachments[0]!.attachmentId).toBe('string')
    expect(mixedAttachments[0]!.mediaType).toBe('image/png')
    expect(mixedAttachments[0]!.storedMediaType).toBe('image/png')
    expect(mixedAttachments[0]!.width).toBe(1)
    expect(mixedAttachments[0]!.height).toBe(1)
    expect(mixedAttachments[0]!.bytes).toBe(PNG_1X1_BYTES.byteLength)
    expect(mixedAttachments[0]!.storedBytes, 'the Store readback proves the durable image byte length').toBe(PNG_1X1_BYTES.byteLength)
    expect(mixedAttachments[0]!.sha256, 'the Store readback proves the durable image bytes').toBe(digest(PNG_1X1_BYTES))
    expect(mixedAttachments[1]!.name).toBe('native-command-a.txt')
    expect(mixedAttachments[1]!.refBytes).toBe(fileABytes.byteLength)
    expect(mixedAttachments[1]!.bytes).toBe(fileABytes.byteLength)
    expect(mixedAttachments[1]!.sha256).toBe(digest(fileABytes))
    expect(mixedAttachments[3]!.name, 'the captured later descriptor name wins over mutation').toBe('native-command-b.txt')
    expect(mixedAttachments[3]!.refBytes).toBe(fileBPayload.byteLength)
    expect(mixedAttachments[3]!.bytes).toBe(fileBPayload.byteLength)
    expect(mixedAttachments[3]!.sha256).toBe(digest(fileBPayload))
    expect(mixedAttachments[1]!.sha256).not.toBe(mixedAttachments[3]!.sha256)

    const mixedWire = commandExecutions(mixedMarker)
    expect(mixedWire).toHaveLength(1)
    expect(mixedWire[0]!.target).toBe(sessionId)
    const wireAttachments = mixedWire[0]!.submittedAttachments!
    expect(wireAttachments.map(part => part.type)).toEqual(['image', 'file', 'image', 'file'])
    expect(wireAttachments[0]!.mediaType).toBe('image/png')
    expect(wireAttachments[0]!.data).toBe(PNG_1X1_BYTES.toString('base64'))
    expect(wireAttachments[2]!.data).toBe(PNG_1X1_BYTES.toString('base64'))
    const mixedUploads = uploads().filter(call => (call.dispatch ?? -1) >= uploadsBeforeMixed)
    expect(mixedUploads).toHaveLength(2)
    expect(mixedUploads[0]!.receipt?.name).toBe('native-command-a.txt')
    expect(mixedUploads[0]!.receipt?.bytes).toBe(fileABytes.byteLength)
    expect(mixedUploads[1]!.receipt?.name, 'the captured later descriptor bytes/name were uploaded').toBe('native-command-b.txt')
    expect(observedCalls.some(call => call.kind === 'upload'
      && (call.receipt?.name === 'mutated-descriptor-name.txt' || call.receipt?.name === 'mutated-slot-name.txt'))).toBe(false)
    expect(mixedUploads[1]!.receipt?.bytes).toBe(fileBPayload.byteLength)
    expect(typeof mixedUploads[0]!.receipt?.receiptId).toBe('string')
    expect(mixedUploads[0]!.receipt?.receiptId).not.toBe(mixedUploads[1]!.receipt?.receiptId)
    expect(mixedUploads[0]!.order).toBeLessThan(mixedWire[0]!.order)
    expect(mixedUploads[1]!.order).toBeLessThan(mixedWire[0]!.order)
    expect(wireAttachments[1]!.receiptId).toBe(mixedUploads[0]!.receipt?.receiptId)
    expect(wireAttachments[3]!.receiptId).toBe(mixedUploads[1]!.receipt?.receiptId)

    const mixedRun = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'command/run' && event.data?.commandId === mixed.commandId,
      'mixed command/run')
    expect(mixedRun.data?.name).toBe('files')
    expect(String(mixedRun.data?.args)).toContain(mixedMarker)
    const mixedDone = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'command/done' && event.data?.commandId === mixed.commandId,
      'mixed command/done')
    expect(mixedDone.data?.kind).toBe('success')
    expect(durableEvents(scene, sessionId).filter(event => event.type === 'command/run'
      && event.data?.commandId === mixed.commandId)).toHaveLength(1)
    expect(durableEvents(scene, sessionId).filter(event => event.type === 'command/done'
      && event.data?.commandId === mixed.commandId)).toHaveLength(1)
    expect(durableEvents(scene, sessionId).some(event => event.type === 'user/message'
      && eventText(event).includes(mixedMarker)), 'a command never inserts a user message').toBe(false)
    expect(observedCalls.filter(call => call.kind === 'commands/list'),
      'a matched generic command needs no catalog preflight').toHaveLength(0)
    pass('mixed-command-attachments', {
      commandId: mixed.commandId,
      sessionId,
      invocation: {
        attachments: mixedAttachments.map(entry => ({
          type: entry.type,
          name: entry.name,
          bytes: entry.bytes,
          storedBytes: entry.storedBytes,
          sha256: entry.sha256,
        })),
      },
      wire: {
        dispatches: mixedWire.length,
        uploadDispatches: uploadDispatches - uploadsBeforeMixed,
        receipts: [wireAttachments[1]!.receiptId, wireAttachments[3]!.receiptId],
        uploads: mixedUploads.map(call => call.receipt),
      },
      capturedInput: {
        slotReplaced: true,
        descriptorMutated: true,
        mutatedName: laterFileDescriptor.name,
      },
      lifecycle: { runSeq: seqOf(mixedRun), doneSeq: seqOf(mixedDone), doneKind: mixedDone.data?.kind },
    })

    // B. A real command that does not declare attachments completes with an
    // official error after the file was staged, and never enters the handler.
    const noFilesMarker = `native-command-no-files-${Date.now()}-${process.pid}`
    const uploadsBeforeNoFiles = uploadDispatches
    const noFiles = await session.command({
      line: `/no-files ${noFilesMarker}`,
      attachments: [{ type: 'file', name: 'native-command-refused.txt', bytes: fileABytes }],
    })
    expect(noFiles.kind, resultSummary(noFiles)).toBe('completed')
    assert(noFiles.kind === 'completed')
    expect(noFiles.result.kind).toBe('error')
    assert(noFiles.result.kind === 'error')
    expect(noFiles.result.text).toContain('does not accept attachments')
    expect(uploadDispatches - uploadsBeforeNoFiles,
      'the ordered file was really staged before the official executor refused it').toBe(1)
    expect(commandExecutions(noFilesMarker)).toHaveLength(1)
    const noFilesRun = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'command/run' && event.data?.commandId === noFiles.commandId,
      'no-files command/run')
    expect(noFilesRun.data?.name).toBe('no-files')
    const noFilesDone = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'command/done' && event.data?.commandId === noFiles.commandId,
      'no-files command/done')
    expect(noFilesDone.data?.kind).toBe('error')
    expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(event =>
      event.kind === 'cfr-command-invocation' && event.command === 'no-files'
      && typeof event.args === 'string' && event.args.includes(noFilesMarker)),
    'an undeclared-attachment refusal never reaches the handler').toBe(false)
    pass('undeclared-command-attachments', {
      commandId: noFiles.commandId,
      result: noFiles.result,
      handlerInvoked: false,
      uploads: 1,
      lifecycle: { runSeq: seqOf(noFilesRun), doneSeq: seqOf(noFilesDone), doneKind: noFilesDone.data?.kind },
    })

    // C. A pre-aborted caller and an invalid tail both finish before staging.
    const preAbort = new AbortController()
    preAbort.abort(new Error('qualification: pre-aborted command'))
    const uploadsBeforePreAbort = uploadDispatches
    const executionsBeforePreAbort = commandExecutions('pre-aborted-').length
    const preAborted = await session.command({
      line: `/files inspect pre-aborted-${mixedMarker}`,
      attachments: [{ type: 'file', name: 'native-command-pre-aborted.txt', bytes: fileABytes }],
      signal: preAbort.signal,
    })
    expect(preAborted, resultSummary(preAborted)).toMatchObject({ kind: 'not-dispatched', code: 'NATIVE_OPERATION_CANCELLED' })
    expect(uploadDispatches, 'a pre-aborted command dispatches no upload').toBe(uploadsBeforePreAbort)
    expect(commandExecutions('pre-aborted-').length).toBe(executionsBeforePreAbort)

    const uploadsBeforeInvalid = uploadDispatches
    const executionsBeforeInvalid = observedCalls.filter(call => call.kind === 'commands/execute').length
    await expect(session.command({
      line: `/files inspect invalid-${mixedMarker}`,
      attachments: [
        { type: 'file', name: 'native-command-valid-first.txt', bytes: fileABytes },
        { type: 'text', text: 'not a command attachment' } as never,
      ],
    })).rejects.toMatchObject({ code: 'NATIVE_CLIENT_INVALID_INPUT' })
    expect(uploadDispatches, 'the complete array is validated before any staging').toBe(uploadsBeforeInvalid)
    expect(observedCalls.filter(call => call.kind === 'commands/execute').length).toBe(executionsBeforeInvalid)
    pass('command-staging-admission', {
      preAborted,
      invalidTail: 'NATIVE_CLIENT_INVALID_INPUT',
      uploads: 0,
      dispatches: 0,
    })

    // D. A caller abort after the real staged receipt keeps the command
    // business-undispatched.
    const stagingAbort = new AbortController()
    let stagingAbortReceipt: string | undefined
    let stagingAbortTriggered = false
    triggerOnUploadResponse = payload => {
      if (stagingAbortTriggered) return
      stagingAbortTriggered = true
      stagingAbortReceipt = typeof payload?.value?.receiptId === 'string' ? payload.value.receiptId : undefined
      stagingAbort.abort(new Error('qualification: abort after the actual staged receipt'))
    }
    const uploadsBeforeStagingAbort = uploadDispatches
    const executionsBeforeStagingAbort = observedCalls.filter(call => call.kind === 'commands/execute').length
    const stagingAbortMarker = `native-command-staging-abort-${Date.now()}-${process.pid}`
    const stagedAbort = await session.command({
      line: `/files inspect ${stagingAbortMarker}`,
      attachments: [{ type: 'file', name: 'native-command-staging-abort.txt', bytes: fileABytes }],
      signal: stagingAbort.signal,
    })
    triggerOnUploadResponse = undefined
    expect(stagedAbort, resultSummary(stagedAbort)).toMatchObject({ kind: 'not-dispatched', code: 'NATIVE_OPERATION_CANCELLED' })
    expect(stagingAbortTriggered).toBe(true)
    expect(typeof stagingAbortReceipt).toBe('string')
    expect(uploadDispatches - uploadsBeforeStagingAbort, 'exactly one real upload dispatch happened before the abort').toBe(1)
    const stagedAbortUpload = defined(uploads().find(call => call.dispatch === uploadsBeforeStagingAbort), 'staged abort upload receipt')
    expect(stagedAbortUpload.receipt?.receiptId).toBe(stagingAbortReceipt)
    expect(observedCalls.filter(call => call.kind === 'commands/execute').length,
      'a staged abort dispatches no business command').toBe(executionsBeforeStagingAbort)
    pass('command-staging-abort', {
      result: stagedAbort,
      uploads: 1,
      receiptId: stagingAbortReceipt,
      dispatches: 0,
    })

    // E. A real completed command whose acknowledgement is lost stays
    // unknown without a fabricated id, and the Host work is observable.
    const deliveryMarker = `native-command-delivery-${Date.now()}-${process.pid}`
    let droppedDelivery: { readonly commandId: string; readonly result: Record<string, any> } | undefined
    interceptCommandResponse = async (line, response) => {
      if (!line.includes(deliveryMarker)) return response
      const payload = await response.clone().json() as Record<string, any>
      assert(payload.result?.ok === true)
      droppedDelivery = {
        commandId: String(payload.result.value.commandId),
        result: payload.result.value.result as Record<string, any>,
      }
      throw new Error('qualification: dropped command acknowledgement')
    }
    const delivery = await session.command({ line: `/files inspect ${deliveryMarker}` })
    interceptCommandResponse = undefined
    expect(delivery.kind, resultSummary(delivery)).toBe('unknown')
    expect('commandId' in delivery ? delivery.commandId : undefined,
      'a lost acknowledgement fabricates no command id').toBeUndefined()
    expect(commandExecutions(deliveryMarker), 'the lost acknowledgement is never replayed').toHaveLength(1)
    const dropped = defined(droppedDelivery, 'actual dropped command execution')
    expect(dropped.result.kind).toBe('success')
    const droppedRun = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'command/run' && event.data?.commandId === dropped.commandId,
      'dropped acknowledgement command/run')
    expect(droppedRun.data?.name).toBe('files')
    const droppedDone = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'command/done' && event.data?.commandId === dropped.commandId,
      'dropped acknowledgement command/done')
    expect(droppedDone.data?.kind).toBe('success')
    const droppedInvocation = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'cfr-command-invocation'
        && typeof event.args === 'string' && event.args.includes(deliveryMarker),
      'dropped acknowledgement Host invocation')
    expect(droppedInvocation.commandId).toBe(dropped.commandId)
    expect(promptDispatches(), 'no command ever falls back to a prompt').toHaveLength(0)
    pass('command-lost-acknowledgement', {
      result: delivery.kind,
      commandId: 'absent',
      dispatches: 1,
      durable: { runSeq: seqOf(droppedRun), doneSeq: seqOf(droppedDone), doneKind: droppedDone.data?.kind },
      hostInvocation: dropped.commandId,
    })

    await session.close()
    evidence.completedAt = new Date().toISOString()
  } catch (error) {
    primary = error
    evidence.status = 'FAIL'
    evidence.error = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error)
    evidence.observedCalls = observedCalls.slice(0, 40)
    save()
    throw error
  } finally {
    globalThis.fetch = originalFetch
    const cleanupErrors: unknown[] = []
    for (const client of [...nativeClients].reverse()) {
      try { await client.close() } catch (error) { cleanupErrors.push(error) }
    }
    for (const host of hosts) {
      if (host.exited) continue
      try { await scene.stopHost(host) } catch (error) { cleanupErrors.push(error) }
    }
    if (previousEnv.HOME === undefined) delete process.env.HOME
    else process.env.HOME = previousEnv.HOME
    if (previousEnv.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousEnv.DSH_HOME
    if (previousEnv.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = previousEnv.SPLIT_PROCESS_DSH_ANCHOR
    try {
      await scene.dispose()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length > 0) {
      if (primary !== undefined) {
        throw new AggregateError([primary, ...cleanupErrors], 'Native command attachment qualification and Scene cleanup both failed')
      }
      evidence.status = 'FAIL'
      evidence.cleanupErrors = cleanupErrors.map(error => error instanceof Error ? error.message : String(error))
      save()
      throw cleanupErrors[0]
    }
    if (primary === undefined) {
      evidence.status = 'PASS'
      save()
    }
  }
})


// ---------------------------------------------------------------------------
// PR4 scoped contributions (S/M): real installed Host + Native Client.
// The four aggregate cases above remain the accepted native regressions; each
// case below owns ONE complete scoped-contribution lifecycle.
// ---------------------------------------------------------------------------

const PR4_TIMEOUT_MS = 900_000
const PR4_S_A_MARKER = 'NATIVE_S_A_MARKER'
const PR4_S_B_MARKER = 'NATIVE_S_B_MARKER'
const PR4_S_LITERAL = 'NATIVE_S_{{literal}}_MARKER'
const PR4_B1_SERVER_TAG = 'b1scope'

/** Restore the process environment after ONE Scene-owned Native test. */
function preserveNativeEnvironment(): () => void {
  const saved = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR,
  }
  return () => {
    if (saved.HOME === undefined) delete process.env.HOME
    else process.env.HOME = saved.HOME
    if (saved.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved.DSH_HOME
    if (saved.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = saved.SPLIT_PROCESS_DSH_ANCHOR
  }
}

async function loadInstalledNative(
  scene: SplitProcessScene,
): Promise<{ readonly attach: (options: NativeAttachOptions) => Promise<NativeClient>; readonly entry: string }> {
  process.env.HOME = scene.installation.base.env.HOME
  process.env.DSH_HOME = scene.installation.dshHome
  process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
  const entry = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'native-client.mjs')
  expect(existsSync(entry), `installed Native entry is absent: ${entry}`).toBe(true)
  const module = await import(pathToFileURL(entry).href) as {
    attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
  }
  return { attach: module.attachNativeClient, entry }
}

async function startPr4B1Host(scene: SplitProcessScene): Promise<SplitProcessHostHandle> {
  return await scene.startHost({ scenario: 'acp-scoped-mcp-b1' })
}

async function attachInstalled(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  attach: (options: NativeAttachOptions) => Promise<NativeClient>,
  callbacks: {
    readonly onQuestion?: NonNullable<NativeAttachOptions['onQuestion']>
    readonly onApproval?: NonNullable<NativeAttachOptions['onApproval']>
  } = {},
): Promise<NativeClient> {
  return await attach({
    dshAnchor: scene.installation.anchor,
    profile: 'pi-tui',
    expectedScopeId: scene.scope.scopeId,
    expectedInstanceId: host.ready.localHost.instanceId,
    ...callbacks,
  })
}

async function createPr4WorkspaceSession(
  scene: SplitProcessScene,
  client: NativeClient,
  label: string,
): Promise<{ readonly sessionId: string; readonly cwd: string; readonly workspaceId: string }> {
  const cwd = join(scene.workDir, `pr4-workspace-${label}`)
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  const workspace = committed(await client.createWorkspace(cwd), `${label}: createWorkspace`)
  const created = committed(
    await client.createSession({ workspaceId: workspace.workspace.workspaceId, agentPreset: 'standard' }),
    `${label}: createSession`,
  )
  return { sessionId: created.sessionId, cwd, workspaceId: workspace.workspace.workspaceId }
}

async function waitB1ModelRecord(
  host: SplitProcessHostHandle,
  sessionId: string,
  marker: string,
  nonce: string,
  label: string,
): Promise<Record<string, any>> {
  return await fixtureHelpers.waitForC1WorkEvent(
    host.workloadRoot!,
    event => event.kind === 'b1-model-tools'
      && event.sessionId === sessionId
      && event.marker === marker
      && event.nonce === nonce,
    label,
    180_000,
  )
}

async function promptAndSettle(
  scene: SplitProcessScene,
  sessionId: string,
  session: NativeSession,
  text: string,
  label: string,
): Promise<string> {
  const request = accepted(await session.prompt({ content: [{ type: 'text', text }] }), `${label}: prompt accepted`)
  await waitForPromptTerminal(scene, sessionId, request.requestId, `${label}: prompt terminal`)
  return request.requestId
}

function readJsonLines(path: string): Record<string, any>[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, any>)
}

async function b1Control(
  host: SplitProcessHostHandle,
  action: string,
  fields: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const controlPath = join(host.workloadRoot!, 'b1-control.json')
  const actionId = `pr4-b1-${randomUUID()}`
  const temporary = `${controlPath}.tmp-${actionId}`
  writeFileSync(temporary, JSON.stringify({ actionId, action, ...fields }), { mode: 0o600 })
  renameSync(temporary, controlPath)
  return await fixtureHelpers.waitForC1WorkEvent(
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
  extraEnv: readonly { readonly name: string; readonly value: string }[] = [],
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
      ...extraEnv,
    ],
  }
}

interface HttpScopedMcpServer {
  readonly url: string
  readonly events: readonly Record<string, any>[]
  waitForEvent(predicate: (event: Record<string, any>) => boolean, label: string, timeoutMs?: number): Promise<Record<string, any>>
  close(): Promise<void>
}

/** Start the run-owned in-process Streamable HTTP MCP fixture. */
async function startHttpScopedMcp(
  tag: string,
  options: { readonly expectedHeaders?: Readonly<Record<string, string>> } = {},
): Promise<HttpScopedMcpServer> {
  const fixture = await import(
    pathToFileURL(join(process.cwd(), 'scripts', 'fixtures', 'scoped-mcp-http-server.mjs')).href
  ) as {
    startScopedMcpHttpServer(options?: {
      readonly tag?: string
      readonly expectedHeaders?: Readonly<Record<string, string>>
    }): Promise<HttpScopedMcpServer>
  }
  const server = await fixture.startScopedMcpHttpServer({ tag, ...options.expectedHeaders === undefined ? {} : { expectedHeaders: options.expectedHeaders } })
  return server
}

async function waitForDurableToolResult(
  scene: SplitProcessScene,
  sessionId: string,
  toolName: string,
  nonce: string,
): Promise<readonly SessionEvent[]> {
  return await waitFor(`durable ${toolName} result`, () => scene.sessionEvents(sessionId) ?? [], events => {
    const call = events.find(event => event.type === 'tool/call'
      && (event.data as Record<string, any>)?.name === toolName
      && JSON.stringify((event.data as Record<string, any>)?.arguments ?? '').includes(nonce))
    if (call === undefined) return false
    const callId = (call.data as Record<string, any>)?.callId
    if (typeof callId !== 'string' || callId === '') return false
    const result = events.find(event => {
      if (event.type !== 'tool/result') return false
      const message = (event.data as Record<string, any>)?.message
      return message?.toolCallId === callId && message?.isError !== true
    })
    return result !== undefined && eventText(result as unknown as SessionEvent).includes(nonce)
  })
}

test('scoped S reaches only the exact Agent, conflicts with ACP by the official section and is reacquirable after close', { timeout: PR4_TIMEOUT_MS }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  const clients: NativeClient[] = []
  let peer: AcpRawPeer | undefined
  let qualification: Awaited<ReturnType<SplitProcessScene['startQualificationClients']>>[number] | undefined
  let primary: unknown
  try {
    const { attach } = await loadInstalledNative(scene)
    const host = await startPr4B1Host(scene)
    const client = await attachInstalled(scene, host, attach)
    clients.push(client)
    const a = await createPr4WorkspaceSession(scene, client, 'c1-a')
    const b = await createPr4WorkspaceSession(scene, client, 'c1-b')
    const sHandle = ok(await client.openSession(a.sessionId, {
      systemPromptAppend: `${PR4_S_A_MARKER} ${PR4_S_LITERAL}`,
    }), 'A: opt-in S open')
    const sibling = ok(await client.openSession(a.sessionId), 'A: ordinary sibling open')
    const bHandle = ok(await client.openSession(b.sessionId), 'B: ordinary open')

    const aNonce = `pr4c1a-${randomUUID().slice(0, 8)}`
    const bNonce = `pr4c1b-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, sHandle, `B1_PLAIN_A ${aNonce}`, 'A: S prompt')
    await promptAndSettle(scene, b.sessionId, bHandle, `B1_PLAIN_A ${bNonce}`, 'B: plain prompt')
    const aFacts = await waitB1ModelRecord(host, a.sessionId, 'B1_PLAIN_A', aNonce, 'A: S model facts')
    const bFacts = await waitB1ModelRecord(host, b.sessionId, 'B1_PLAIN_A', bNonce, 'B: plain model facts')
    expect(aFacts.nativeSystemPrompt?.markers?.a, 'the exact A Agent receives ONE S append').toBe(1)
    expect(aFacts.nativeSystemPrompt?.literalPreserved, 'literal append bytes are preserved').toBe(true)
    expect(bFacts.nativeSystemPrompt?.markers, 'another Agent receives no append').toEqual({ a: 0, b: 0 })

    // Enable the real local ACP front door and prove the official same-section
    // conflict: another ingress cannot obtain a second S append on the SAME Agent.
    qualification = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    expect(await scene.acpAccess(qualification, true), 'enable the ACP listener').toMatchObject({ ok: true, status: 'enabled' })
    peer = new AcpRawPeer(await scene.openAcpRaw(host))
    const initialized = await peer.initialize()
    expect(initialized.result?.protocolVersion, 'ACP initialize').toBe(1)
    const conflict = await peer.request('session/resume', {
      sessionId: a.sessionId,
      cwd: a.cwd,
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: PR4_S_B_MARKER }] },
    })
    expect(conflict.result, 'the same-section ACP append must not attach').toBeUndefined()
    expect(conflict.error?.data?.sessionId, 'the refusal preserves the requested Session id').toBe(a.sessionId)
    expect(conflict.error?.data?.code, 'the conflict uses the stable ACP View classification').toBe('LOCAL_ACP_VIEW_HOST_ERROR')
    expect(conflict.error?.data?.reason, 'the official same-section registration failed').toBe('system-prompt-registration-failed')
    // A plain ACP resume on the same Session succeeds and leaves the Native S
    // contribution intact (different kind / no append request).
    const plainResume = await peer.request('session/resume', { sessionId: a.sessionId, cwd: a.cwd })
    expect(plainResume.error, 'ordinary ACP resume must attach').toBeUndefined()
    expect(plainResume.result, 'ordinary ACP resume answers the attached config cut').toBeTypeOf('object')
    const intactNonce = `pr4c1-intact-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, sibling, `B1_PLAIN_A ${intactNonce}`, 'A: S after ACP refusal')
    const intactFacts = await waitB1ModelRecord(host, a.sessionId, 'B1_PLAIN_A', intactNonce, 'A: S intact facts')
    expect(intactFacts.nativeSystemPrompt?.markers?.a, 'the original Native S survives the ACP refusal').toBe(1)
    const closed = await peer.request('session/close', { sessionId: a.sessionId })
    expect(closed.error, 'ACP close must settle').toBeUndefined()

    // Explicit close retires the Native S; a fresh Native S on the same Agent
    // succeeds and the retired marker never reappears.
    await sHandle.close()
    const reacquired = ok(await client.openSession(a.sessionId, { systemPromptAppend: PR4_S_B_MARKER }), 'A: reacquire S')
    const reNonce = `pr4c1c-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, reacquired, `B1_PLAIN_A ${reNonce}`, 'A: reacquired S prompt')
    const reFacts = await waitB1ModelRecord(host, a.sessionId, 'B1_PLAIN_A', reNonce, 'A: reacquired model facts')
    expect(reFacts.nativeSystemPrompt?.markers, 'the retired append is gone and only the successor is present').toEqual({ a: 0, b: 1 })
    // The ordinary sibling handle is still live on the same Session.
    const siblingNonce = `pr4c1d-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, sibling, `B1_PLAIN_A ${siblingNonce}`, 'A: sibling prompt')
    expect((await waitB1ModelRecord(host, a.sessionId, 'B1_PLAIN_A', siblingNonce, 'A: sibling model facts'))
      .nativeSystemPrompt?.markers?.b, 'the sibling handle sees the shared Agent contribution').toBe(1)
    primary = { sessionId: a.sessionId, siblingSessionId: b.sessionId }
    await reacquired.close()
    await sibling.close()
    await bHandle.close()
    await client.close()
  } finally {
    try { await peer?.close() } catch { /* carrier already gone */ }
    for (const client of clients.reverse()) {
      try { await client.close() } catch { /* already closed */ }
    }
    if (qualification !== undefined) {
      try { await scene.signalEntry(qualification, 'SIGTERM') } catch { /* already gone */ }
      try { await scene.finishEntry(qualification) } catch { /* already gone */ }
    }
    restoreEnv()
    await scene.dispose()
  }
  expect(primary).toMatchObject({ sessionId: expect.any(String) })
})

test('scoped M coexists with ACP S, survives the S owner close and retires before a successor', { timeout: PR4_TIMEOUT_MS }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  const clients: NativeClient[] = []
  let acp: AcpRawPeer | undefined
  let qualification: Awaited<ReturnType<SplitProcessScene['startQualificationClients']>>[number] | undefined
  let primary: unknown
  try {
    const { attach } = await loadInstalledNative(scene)
    const host = await startPr4B1Host(scene)
    const client = await attachInstalled(scene, host, attach)
    clients.push(client)
    const a = await createPr4WorkspaceSession(scene, client, 'c2-a')
    const b = await createPr4WorkspaceSession(scene, client, 'c2-b')
    const bHandle = ok(await client.openSession(b.sessionId), 'B: ordinary open')

    // The real local ACP View holds S on A; the Native Client holds M.
    qualification = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    expect(await scene.acpAccess(qualification, true), 'enable the ACP listener').toMatchObject({ ok: true, status: 'enabled' })
    acp = new AcpRawPeer(await scene.openAcpRaw(host))
    await acp.initialize()
    const acpS = await acp.request('session/resume', {
      sessionId: a.sessionId,
      cwd: a.cwd,
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: PR4_S_B_MARKER }] },
    })
    expect(acpS.error, 'the ACP S View attaches').toBeUndefined()

    const nativeNonce = `pr4c2a-${randomUUID().slice(0, 8)}`
    const nativeProof = join(host.workloadRoot!, 'b1-native-server.jsonl')
    const mHandle = ok(await client.openSession(a.sessionId, {
      mcpServers: [b1ServerDeclaration(host, 'b1scope', nativeNonce, nativeProof, [
        { name: 'B0_ENV_SENTINEL', value: 'pr4-stdio-env-sentinel' },
      ])],
    }), 'A: Native M open')

    const echoNonce = `pr4c2-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, mHandle, `B1_ECHO_A ${echoNonce}`, 'A: Native M echo')
    const echoFacts = await waitB1ModelRecord(host, a.sessionId, 'B1_ECHO_A', echoNonce, 'A: MCP model facts')
    expect(echoFacts.hasEchoTool, 'the exact Agent sees the Native scoped MCP echo tool').toBe(true)
    expect(echoFacts.nativeSystemPrompt?.markers?.b, 'the ACP-owned S is present before its close').toBe(1)
    await waitForDurableToolResult(scene, a.sessionId, 'mcp__b1scope__echo', echoNonce)
    const serverStart = await waitFor('Native MCP server start proof', () => readJsonLines(nativeProof), events => {
      return events.some(event => event.kind === 'server-start')
    })
    const started = serverStart.find(event => event.kind === 'server-start')!
    expect(realpathSync(String(started.cwd)), 'stdio MCP runs in the exact Host Session cwd').toBe(realpathSync(a.cwd))
    expect(started.envSentinel, 'the stdio child receives the requested literal env').toBe('pr4-stdio-env-sentinel')
    const nativeChild = await childKernelIdentityFromProof(nativeProof)

    const plainNonce = `pr4c2b-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, b.sessionId, bHandle, `B1_PLAIN_A ${plainNonce}`, 'B: plain prompt')
    const plainFacts = await waitB1ModelRecord(host, b.sessionId, 'B1_PLAIN_A', plainNonce, 'B: plain model facts')
    expect(plainFacts.hasEchoTool, 'another Agent never sees the MCP tool').toBe(false)

    // Closing the ACP S owner must not affect the Native M hold.
    expect((await acp.request('session/close', { sessionId: a.sessionId })).error, 'ACP S close settles').toBeUndefined()
    const echoAfterSClose = `pr4c2c-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, mHandle, `B1_ECHO_A ${echoAfterSClose}`, 'A: M after S close')
    const afterSClose = await waitB1ModelRecord(host, a.sessionId, 'B1_ECHO_A', echoAfterSClose, 'A: M still live')
    expect(afterSClose.hasEchoTool, 'the Native M hold survives the ACP S close').toBe(true)
    expect(afterSClose.nativeSystemPrompt?.markers?.b, 'the closed ACP S is absent from the next turn').toBe(0)

    // A same-kind M from the ACP ingress must be refused while Native owns M.
    const conflict = await acp.request('session/resume', {
      sessionId: a.sessionId,
      cwd: a.cwd,
      mcpServers: [b1ServerDeclaration(host, 'b1other', `pr4c2d-${randomUUID().slice(0, 8)}`,
        join(host.workloadRoot!, 'b1-conflict-server.jsonl'))],
    })
    expect(conflict.result, 'the second M reservation must not attach').toBeUndefined()
    expect(conflict.error?.data?.code, 'the same-kind conflict uses the stable ACP busy family').toBe('LOCAL_ACP_MCP_AGENT_BUSY')
    const recovered = await acp.request('session/resume', { sessionId: a.sessionId, cwd: a.cwd })
    expect(recovered.error, 'a plain ACP resume recovers after the M refusal').toBeUndefined()
    await acp.request('session/close', { sessionId: a.sessionId })

    // The Native close is local; the Host retires the exact M set at the real
    // maintenance terminal before a successor may reserve it.
    await mHandle.close()
    const absent = await waitFor('Native M tool absence after Host retirement', async () => {
      const probe = await b1Control(host!, 'probe', { sessionId: a.sessionId })
      return Array.isArray(probe.toolNames) ? probe.toolNames as string[] : []
    }, names => !names.includes('mcp__b1scope__echo'), 120_000)
    expect(absent, 'the Host confirms exact tool absence').toBeTruthy()
    await waitForChildTerminal(nativeChild, 'Native MCP child terminal after confirmed retirement')

    const acpNonce = `pr4c2e-${randomUUID().slice(0, 8)}`
    const acpProof = join(host.workloadRoot!, 'b1-acp-server.jsonl')
    const acpM = await acp.request('session/resume', {
      sessionId: a.sessionId,
      cwd: a.cwd,
      mcpServers: [b1ServerDeclaration(host, 'b1scope', acpNonce, acpProof)],
    })
    expect(acpM.error, 'the ACP M successor attaches after the confirmed terminal').toBeUndefined()
    const acpPromptNonce = `pr4c2f-${randomUUID().slice(0, 8)}`
    const acpPrompt = await acp.request('session/prompt', {
      sessionId: a.sessionId,
      prompt: [{ type: 'text', text: `B1_ECHO_A ${acpPromptNonce}` }],
    }, 180_000)
    expect(acpPrompt.error, 'the ACP prompt settles').toBeUndefined()
    expect(acpPrompt.result?.stopReason, 'the ACP prompt reaches end_turn').toBe('end_turn')
    await waitForDurableToolResult(scene, a.sessionId, 'mcp__b1scope__echo', acpPromptNonce)
    await waitFor('ACP MCP server start proof', () => readJsonLines(acpProof), records => {
      return records.some(event => event.kind === 'server-start')
    })
    const acpChild = await childKernelIdentityFromProof(acpProof)

    // Cross-kind coexistence in the other direction: a Native S sibling and the
    // ACP-owned M on the same Agent. The sibling's real turn executes the tool.
    const nativeS = ok(await client.openSession(a.sessionId, { systemPromptAppend: PR4_S_A_MARKER }), 'A: Native S sibling')
    const siblingEcho = `pr4c2g-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, nativeS, `B1_ECHO_A ${siblingEcho}`, 'A: Native S with ACP M')
    const siblingFacts = await waitB1ModelRecord(host, a.sessionId, 'B1_ECHO_A', siblingEcho, 'A: S + M model facts')
    expect(siblingFacts.hasEchoTool, 'the Native turn sees the ACP-owned M tool').toBe(true)
    expect(siblingFacts.nativeSystemPrompt?.markers?.a, 'the Native S append is present on that turn').toBe(1)
    await waitForDurableToolResult(scene, a.sessionId, 'mcp__b1scope__echo', siblingEcho)

    // Reverse retirement: close the ACP M View and prove the Native S sibling
    // remains live while its tool disappears.
    expect((await acp.request('session/close', { sessionId: a.sessionId })).error, 'ACP M close settles').toBeUndefined()
    await waitFor('ACP M tool absence after close', async () => {
      const probe = await b1Control(host!, 'probe', { sessionId: a.sessionId })
      return Array.isArray(probe.toolNames) ? probe.toolNames as string[] : []
    }, names => !names.includes('mcp__b1scope__echo'), 120_000)
    await waitForChildTerminal(acpChild, 'ACP MCP child terminal after close')
    const reverseNonce = `pr4c2j-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, nativeS, `B1_PLAIN_A ${reverseNonce}`, 'A: S after M close')
    const reverseFacts = await waitB1ModelRecord(host, a.sessionId, 'B1_PLAIN_A', reverseNonce, 'A: S after M close facts')
    expect(reverseFacts.nativeSystemPrompt?.markers?.a, 'the Native S survives the ACP M retirement').toBe(1)
    expect(reverseFacts.hasEchoTool, 'the retired ACP M tool is absent from the S turn').toBe(false)

    primary = { sessionId: a.sessionId, bSessionId: b.sessionId }
    await nativeS.close()
    await bHandle.close()
    await client.close()
  } finally {
    try { await acp?.close() } catch { /* carrier already gone */ }
    for (const client of clients.reverse()) {
      try { await client.close() } catch { /* already closed */ }
    }
    if (qualification !== undefined) {
      try { await scene.signalEntry(qualification, 'SIGTERM') } catch { /* already gone */ }
      try { await scene.finishEntry(qualification) } catch { /* already gone */ }
    }
    restoreEnv()
    await scene.dispose()
  }
  expect(primary).toMatchObject({ sessionId: expect.any(String) })
})

/** Read one exact MCP child's kernel identity while it is alive. */
async function childKernelIdentityFromProof(proofPath: string, kind = 'server-start'): Promise<KernelProcessIdentity> {
  const deadline = Date.now() + 2_000
  for (;;) {
    const record = readJsonLines(proofPath).filter(entry => entry.kind === kind).at(-1)
    const pid = Number(record?.pid)
    if (Number.isInteger(pid) && pid > 0) {
      const observed = readKernelProcess(pid)
      if (observed.kind === 'alive') return observed.identity
      if (observed.kind === 'gone') {
        throw new Error(`the ${kind} proof names an MCP child that is already gone before identity capture: ${JSON.stringify(record)}`)
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`the ${kind} proof names no live MCP child: record=${JSON.stringify(record)}`)
    }
    await sleep(10)
  }
}

/** Wait for the exact captured child identity to leave the kernel. */
async function waitForChildTerminal(identity: KernelProcessIdentity, label: string): Promise<void> {
  await waitFor(label, () => sameKernelProcess(identity, readKernelProcess(identity.pid)),
    classification => classification === 'gone' || classification === 'different', 120_000)
}

/** Read the real Host prompt assembly until one exact test marker is absent. */
async function waitForPromptMarkerAbsent(
  host: SplitProcessHostHandle,
  sessionId: string,
  marker: 'hasA' | 'hasB',
): Promise<void> {
  await waitFor(`Host prompt section ${marker} absent`, async () => {
    return await b1Control(host, 'prompt-sections', { sessionId })
  }, result => result.agentPresent === true && result[marker] === false, 60_000)
}

test.skipIf(process.platform === 'darwin')('scoped HTTP M executes the loopback tool with literal headers', { timeout: PR4_TIMEOUT_MS }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  const clients: NativeClient[] = []
  let host: SplitProcessHostHandle | undefined
  const header = 'Bearer pr4-http-sentinel'
  try {
    const { attach } = await loadInstalledNative(scene)
    host = await startPr4B1Host(scene)
    const client = await attachInstalled(scene, host, attach)
    clients.push(client)
    const a = await createPr4WorkspaceSession(scene, client, 'c2-http')
    const httpServer = await startHttpScopedMcp('b1http', { expectedHeaders: { authorization: header } })
    try {
      const httpHandle = ok(await client.openSession(a.sessionId, {
        mcpServers: [{ name: 'b1scope', type: 'http', url: httpServer.url, headers: [{ name: 'Authorization', value: header }] }],
      }), 'HTTP: Native Streamable HTTP M open')
      const httpEcho = `pr4c2i-${randomUUID().slice(0, 8)}`
      await promptAndSettle(scene, a.sessionId, httpHandle, `B1_ECHO_A ${httpEcho}`, 'HTTP: Native M echo')
      const httpFacts = await waitB1ModelRecord(host, a.sessionId, 'B1_ECHO_A', httpEcho, 'HTTP: model facts')
      expect(httpFacts.hasEchoTool, 'the exact Agent sees the HTTP MCP echo tool').toBe(true)
      await waitForDurableToolResult(scene, a.sessionId, 'mcp__b1scope__echo', httpEcho)
      const httpCall = await httpServer.waitForEvent(event => event.kind === 'tools/call', 'HTTP MCP tools/call proof')
      expect(httpCall.name, 'the HTTP fixture received the scoped echo call').toBe('echo')
      const request = httpServer.events.find(event => event.kind === 'request' && event.rpcMethod === 'tools/call')
      expect(request?.headerMatches?.authorization, 'the literal HTTP header reached the real request').toBe(true)
      await httpHandle.close()
    } finally {
      await httpServer.close()
    }
  } finally {
    for (const client of clients.reverse()) {
      try { await client.close() } catch { /* already closed */ }
    }
    if (host !== undefined && !host.exited) await scene.stopHost(host)
    restoreEnv()
    await scene.dispose()
  }
})

test('scoped M pending startup is exclusive, aborts honestly on root close and leaves no tool', { timeout: PR4_TIMEOUT_MS }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  const clients: NativeClient[] = []
  let acp: AcpRawPeer | undefined
  let qualification: Awaited<ReturnType<SplitProcessScene['startQualificationClients']>>[number] | undefined
  try {
    const { attach } = await loadInstalledNative(scene)
    const host = await startPr4B1Host(scene)
    const client = await attachInstalled(scene, host, attach)
    clients.push(client)
    const a = await createPr4WorkspaceSession(scene, client, 'c3a')
    qualification = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    await scene.acpAccess(qualification, true)
    acp = new AcpRawPeer(await scene.openAcpRaw(host))
    await acp.initialize()

    const hangProof = join(host.workloadRoot!, 'b1-hang-server.jsonl')
    const hang = b1ServerDeclaration(host, 'b1scope', `pr4c3a-${randomUUID().slice(0, 8)}`, hangProof,
      [{ name: 'B0_HANG_STARTUP', value: '1' }])
    const opening = client.openSession(a.sessionId, { mcpServers: [hang] })
    await waitFor('hung MCP startup child', () => readJsonLines(hangProof), records => {
      return records.some(record => record.kind === 'startup-hang')
    })
    const hungChild = await childKernelIdentityFromProof(hangProof)
    const pendingConflict = await acp.request('session/resume', {
      sessionId: a.sessionId,
      cwd: a.cwd,
      mcpServers: [b1ServerDeclaration(host, 'b1other', `pr4c3b-${randomUUID().slice(0, 8)}`,
        join(host.workloadRoot!, 'b1-pending-conflict.jsonl'))],
    })
    expect(pendingConflict.error?.data?.code, 'a pending reservation is exclusive across ingress').toBe('LOCAL_ACP_MCP_AGENT_BUSY')
    const nativePendingProof = join(host.workloadRoot!, 'b1-native-pending-conflict.jsonl')
    const nativePendingConflict = await client.openSession(a.sessionId, {
      mcpServers: [b1ServerDeclaration(host, 'b1other', `pr4c3n-${randomUUID().slice(0, 8)}`, nativePendingProof)],
    })
    expect(nativePendingConflict.kind, 'the Native facade also refuses the pending exact Agent').toBe('unavailable')
    assert(nativePendingConflict.kind === 'unavailable')
    expect(nativePendingConflict.code, 'the Native conflict is not the ordinary ACP busy family').toBe('NATIVE_CONTRIBUTION_CONFLICT')
    expect(readJsonLines(nativePendingProof), 'the refused Native conflict starts no second child').toHaveLength(0)
    const closing = client.close()
    const openingResult = await opening
    expect(openingResult.kind, 'the root close aborts the pending open honestly').not.toBe('ok')
    await closing
    clients.pop()
    await waitForChildTerminal(hungChild, 'hung MCP child terminal after root close')
    const probeAfterHang = await b1Control(host, 'probe', { sessionId: a.sessionId })
    expect(probeAfterHang.toolNames ?? [], 'the hung child never publishes a tool').not.toContain('mcp__b1scope__echo')
    // The aborted pending mount owned no Fiber; its reservation must be gone,
    // not fenced forever, for the SAME exact Agent.
    const successor = await attachInstalled(scene, host, attach)
    clients.push(successor)
    const successorProof = join(host.workloadRoot!, 'b1-c3-successor.jsonl')
    const successorHandle = ok(await successor.openSession(a.sessionId, {
      mcpServers: [b1ServerDeclaration(host, 'b1scope', `pr4c3i-${randomUUID().slice(0, 8)}`, successorProof)],
    }), 'A: successor M after the aborted pending mount')
    const successorNonce = `pr4c3j-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, successorHandle, `B1_ECHO_A ${successorNonce}`, 'A: successor echo')
    const successorFacts = await waitB1ModelRecord(host, a.sessionId, 'B1_ECHO_A', successorNonce, 'A: successor facts')
    expect(successorFacts.hasEchoTool, 'the same exact Agent admits a fresh M set').toBe(true)
    await successorHandle.close()
    await successor.close()
  } finally {
    try { await acp?.close() } catch { /* carrier already gone */ }
    for (const client of clients.reverse()) {
      try { await client.close() } catch { /* already closed */ }
    }
    if (qualification !== undefined) {
      try { await scene.signalEntry(qualification, 'SIGTERM') } catch { /* already gone */ }
      try { await scene.finishEntry(qualification) } catch { /* already gone */ }
    }
    restoreEnv()
    await scene.dispose()
  }
})

test('scoped partial mount rolls back its own S and keeps the existing ACP M reservation live', { timeout: PR4_TIMEOUT_MS }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  const clients: NativeClient[] = []
  let acp: AcpRawPeer | undefined
  let qualification: Awaited<ReturnType<SplitProcessScene['startQualificationClients']>>[number] | undefined
  let a: Awaited<ReturnType<typeof createPr4WorkspaceSession>>
  try {
    const { attach } = await loadInstalledNative(scene)
    const host = await startPr4B1Host(scene)
    const client = await attachInstalled(scene, host, attach)
    clients.push(client)
    a = await createPr4WorkspaceSession(scene, client, 'c3b')
    await expect(client.openSession(a.sessionId, { systemPromptAppend: 42 as never }))
      .rejects.toMatchObject({ code: 'NATIVE_CLIENT_INVALID_INPUT' })
    await expect(client.openSession(a.sessionId, {
      mcpServers: [{ name: 'invalid', command: '/bin/true', args: [], env: [], extra: true } as never],
    })).rejects.toMatchObject({ code: 'NATIVE_CLIENT_INVALID_INPUT' })

    const goodProof = join(host.workloadRoot!, 'b1-partial-good.jsonl')
    const failProof = join(host.workloadRoot!, 'b1-partial-fail.jsonl')
    const partialOpening = client.openSession(a.sessionId, {
      systemPromptAppend: PR4_S_A_MARKER,
      mcpServers: [
        b1ServerDeclaration(host, 'b1scope', `pr4c3c-${randomUUID().slice(0, 8)}`, goodProof),
        b1ServerDeclaration(host, 'b1scope-fail', `pr4c3d-${randomUUID().slice(0, 8)}`, failProof,
          [{ name: 'B0_BOOT_FAIL', value: '1' }]),
      ],
    })
    await waitFor('first partial MCP child completed startup', () => readJsonLines(goodProof), records => {
      return records.some(record => record.kind === 'server-start')
        && records.some(record => record.kind === 'tools/list')
    })
    const goodChild = await childKernelIdentityFromProof(goodProof)
    const partial = await partialOpening
    expect(partial.kind, 'a partial set never publishes an ok handle').toBe('unavailable')
    assert(partial.kind === 'unavailable')
    expect(partial.code, 'a failed MCP start keeps the stable public refusal code').toBe('NATIVE_CONTRIBUTION_START_FAILED')
    expect(readJsonLines(failProof).some(record => record.kind === 'server-boot-fail'),
      'the second declaration really failed before its handshake').toBe(true)
    await waitForChildTerminal(goodChild, 'first MCP child terminal after partial rollback')
    const partialProbe = await b1Control(host, 'probe', { sessionId: a.sessionId })
    expect(partialProbe.toolNames ?? [], 'the failed partial set publishes no tool').not.toContain('mcp__b1scope__echo')
    await waitForPromptMarkerAbsent(host, a.sessionId, 'hasA')
    // A plain model request is the authoritative S-effect read: the failed
    // open's own append must not be present after its child terminal.
    const plainRollback = ok(await client.openSession(a.sessionId), 'A: plain handle for rollback read')
    const rollbackNonce = `pr4c3e-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, plainRollback, `B1_PLAIN_A ${rollbackNonce}`, 'A: rollback S prompt')
    const rollbackFacts = await waitB1ModelRecord(host, a.sessionId, 'B1_PLAIN_A', rollbackNonce, 'A: rollback model facts')
    expect(rollbackFacts.nativeSystemPrompt?.markers, 'the failed open rolled back its exact S append').toEqual({ a: 0, b: 0 })
    expect(rollbackFacts.hasEchoTool, 'the failed open rolled back its tool set').toBe(false)
    await plainRollback.close()

    qualification = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    await scene.acpAccess(qualification, true)
    acp = new AcpRawPeer(await scene.openAcpRaw(host))
    await acp.initialize()
    // A fresh Agent proves the conflict classification without a lingering S
    // from the previous phase: the request's own S registers cleanly, then the
    // ACP-owned M reservation refuses it.
    const freshA = await createPr4WorkspaceSession(scene, client, 'c3b-acp')
    const acpMProof = join(host.workloadRoot!, 'b1-c3-acp-server.jsonl')
    const acpM = await acp.request('session/resume', {
      sessionId: freshA.sessionId,
      cwd: freshA.cwd,
      mcpServers: [b1ServerDeclaration(host, 'b1scope', `pr4c3f-${randomUUID().slice(0, 8)}`, acpMProof)],
    })
    expect(acpM.error, 'the ACP M View attaches').toBeUndefined()
    // M-only first proves the cross-kind reservation is seen by the Native
    // facade; the S+M request then proves its own S is rolled back.
    const mOnly = await client.openSession(freshA.sessionId, {
      mcpServers: [b1ServerDeclaration(host, 'b1other', `pr4c3m-${randomUUID().slice(0, 8)}`,
        join(host.workloadRoot!, 'b1-c3-native-m-only.jsonl'))],
    })
    expect(mOnly.kind, 'the ACP-owned M reservation is visible to the Native facade').toBe('unavailable')
    assert(mOnly.kind === 'unavailable')
    expect(mOnly.code, 'the Native M-only conflict keeps the fixed public code').toBe('NATIVE_CONTRIBUTION_CONFLICT')
    const ownSiblingConflict = await client.openSession(freshA.sessionId, {
      systemPromptAppend: PR4_S_B_MARKER,
      mcpServers: [b1ServerDeclaration(host, 'b1other', `pr4c3g-${randomUUID().slice(0, 8)}`,
        join(host.workloadRoot!, 'b1-c3-native-conflict.jsonl'))],
    })
    expect(ownSiblingConflict.kind, 'the Native S+M conflict refuses the open').toBe('unavailable')
    assert(ownSiblingConflict.kind === 'unavailable')
    expect(ownSiblingConflict.code, 'the reservation conflict keeps the fixed public code').toBe('NATIVE_CONTRIBUTION_CONFLICT')
    await waitForPromptMarkerAbsent(host, freshA.sessionId, 'hasB')
    // The same Agent's next real ACP model request is the authoritative S
    // absence read; no second S open is used as a teardown probe.
    const acpEchoNonce = `pr4c3h-${randomUUID().slice(0, 8)}`
    const acpPrompt = await acp.request('session/prompt', {
      sessionId: freshA.sessionId,
      prompt: [{ type: 'text', text: `B1_PLAIN_A ${acpEchoNonce}` }],
    }, 180_000)
    expect(acpPrompt.result?.stopReason, 'the ACP turn settles after the refused Native request').toBe('end_turn')
    const acpFacts = await waitB1ModelRecord(host, freshA.sessionId, 'B1_PLAIN_A', acpEchoNonce, 'fresh Agent: ACP-after-refusal facts')
    expect(acpFacts.nativeSystemPrompt?.markers, 'the refused Native S was rolled back').toEqual({ a: 0, b: 0 })
    expect(acpFacts.hasEchoTool, 'the ACP-owned M remains live').toBe(true)
    expect((await acp.request('session/close', { sessionId: freshA.sessionId })).error).toBeUndefined()
  } finally {
    try { await acp?.close() } catch { /* carrier already gone */ }
    for (const client of clients.reverse()) {
      try { await client.close() } catch { /* already closed */ }
    }
    if (qualification !== undefined) {
      try { await scene.signalEntry(qualification, 'SIGTERM') } catch { /* already gone */ }
      try { await scene.finishEntry(qualification) } catch { /* already gone */ }
    }
    restoreEnv()
    await scene.dispose()
  }
})

test('facade withdrawal stales only the opt-in handle, keeps the root current and retires its Host M set', { timeout: PR4_TIMEOUT_MS }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  const clients: NativeClient[] = []
  let acp: AcpRawPeer | undefined
  let qualification: Awaited<ReturnType<SplitProcessScene['startQualificationClients']>>[number] | undefined
  try {
    const { attach } = await loadInstalledNative(scene)
    const host = await startPr4B1Host(scene)
    let approvals = 0
    const questionRequests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
    const questionGates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>>> = []
    const client = await attachInstalled(scene, host, attach, {
      onApproval: async () => {
        approvals += 1
        return 'allowed-once'
      },
      onQuestion: async request => {
        questionRequests.push(request)
        const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
        questionGates.push(gate)
        return await withAbort(gate.promise, request.signal)
      },
    })
    clients.push(client)
    const a = await createPr4WorkspaceSession(scene, client, 'c5-a')
    const b = await createPr4WorkspaceSession(scene, client, 'c5-b')
    const proof = join(host.workloadRoot!, 'b1-c5-server.jsonl')
    const optIn = ok(await client.openSession(a.sessionId, {
      systemPromptAppend: PR4_S_A_MARKER,
      mcpServers: [b1ServerDeclaration(host, 'b1scope', `pr4c5-${randomUUID().slice(0, 8)}`, proof)],
    }), 'A: opt-in S+M')
    const sibling = ok(await client.openSession(a.sessionId), 'A: ordinary sibling after opt-in')
    const nonce = `pr4c5a-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, optIn, `B1_ECHO_A ${nonce}`, 'A: opt-in echo')
    expect((await waitB1ModelRecord(host, a.sessionId, 'B1_ECHO_A', nonce, 'A: opt-in facts')).hasEchoTool).toBe(true)
    const questionNonce = `pr4c5q-${randomUUID().slice(0, 8)}`
    accepted(await optIn.prompt({ content: [{ type: 'text', text: `B1_QUESTION_A ${questionNonce}` }] }), 'A: opt-in pending Question')
    const firstQuestion = defined(await waitFor('contribution-loss first Question callback', () => questionRequests[0],
      value => value !== undefined), 'contribution-loss first Question callback')
    const questionCallId = firstQuestion.callId
    const questionToolCall = await scene.waitForSessionEvent(a.sessionId, 0,
      event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
      'contribution-loss question tool/call')
    const questionToolCallId = String(questionToolCall.data?.callId)
    expect(ok(await client.status(), 'contribution-loss Question pending').pendingInteractions).toBe(1)
    const withdrawnChild = await childKernelIdentityFromProof(proof)
    const observed: string[] = []
    let reentrantClose: Promise<void> | undefined
    const offSnapshot = optIn.subscribe(result => {
      observed.push(`snapshot:${result.kind}`)
      if (result.kind === 'stale' && reentrantClose === undefined) {
        reentrantClose = optIn.close()
      }
    })
    const offSubagents = optIn.observeSubagents(result => { observed.push(`subagents:${result.kind}`) })

    qualification = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    await scene.acpAccess(qualification, true)
    acp = new AcpRawPeer(await scene.openAcpRaw(host))
    await acp.initialize()
    const acpProof = join(host.workloadRoot!, 'b1-c5-acp-server.jsonl')
    const acpM = await acp.request('session/resume', {
      sessionId: b.sessionId,
      cwd: b.cwd,
      mcpServers: [b1ServerDeclaration(host, 'b1scope', `pr4c5c-${randomUUID().slice(0, 8)}`, acpProof)],
    })
    expect(acpM.error, 'the independent ACP M attaches on B before withdrawal').toBeUndefined()

    // A SEPARATE exact Session has already acquired S and is still pending M
    // when the same facade is withdrawn. The group must never publish; the
    // previously acquired S ends while the M hold is pending, and the real
    // child is gone before any successor may use this Session.
    const pendingSession = await createPr4WorkspaceSession(scene, client, 'c5-pending')
    const pendingHangProof = join(host.workloadRoot!, 'b1-c5-pending-hang.jsonl')
    const pendingOpening = client.openSession(pendingSession.sessionId, {
      systemPromptAppend: PR4_S_A_MARKER,
      mcpServers: [b1ServerDeclaration(host, 'b1scope', `pr4c5p-${randomUUID().slice(0, 8)}`,
        pendingHangProof, [{ name: 'B0_HANG_STARTUP', value: '1' }])],
    })
    await waitFor('pending group M child startup', () => readJsonLines(pendingHangProof), records => {
      return records.some(record => record.kind === 'startup-hang')
    })
    const pendingChild = await childKernelIdentityFromProof(pendingHangProof)

    const withdraw = await b1Control(host, 'facade-withdraw')
    expect(withdraw.ok, 'the exact facade child was withdrawn').toBe(true)
    expect(withdraw.serviceAfter, 'the facade service is gone after withdrawal').toBe(false)
    expect(withdraw.ownerFiberUidAfter, 'the root runtime owner fiber is unchanged').toBe(withdraw.ownerFiberUid)
    expect(withdraw.hostPidAfter, 'the Host process is unchanged').toBe(withdraw.hostPid)
    expect(withdraw.facadeFiberUidAfter, 'the facade fiber really terminated').toBeNull()
    await waitFor('contribution-loss withdrawn signal', () => firstQuestion.signal?.aborted, aborted => aborted === true)
    const secondQuestion = defined(await waitFor('contribution-loss same-invocation successor', () => questionRequests[1],
      value => value !== undefined), 'contribution-loss same-invocation successor')
    expect(secondQuestion.callId).toBe(questionCallId)
    expect(secondQuestion.sessionId).toBe(a.sessionId)
    expect(ok(await client.status(), 'contribution-loss successor pending').pendingInteractions).toBe(1)
    const questionGate = defined(questionGates[questionRequests.indexOf(secondQuestion)], 'contribution-loss successor gate')
    questionGate.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
    const questionSettled = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'question-settled' && event.sessionId === a.sessionId,
      'contribution-loss Host settlement')
    expect(questionSettled.answers?.[0]?.selected?.[0]).toBe('Proceed')
    const questionResult = await scene.waitForSessionEvent(a.sessionId, 0,
      event => event.type === 'tool/result' && event.data?.message?.toolCallId === questionToolCallId,
      'contribution-loss Question tool/result')
    expect(questionResult.data?.message?.isError).not.toBe(true)
    await waitFor('contribution-loss pending zero', () => ok(client.status(), 'contribution-loss final status').pendingInteractions, pending => pending === 0)

    const pendingResult = await pendingOpening
    expect(pendingResult.kind, 'a pending S+M acquisition never publishes after withdrawal').not.toBe('ok')
    await waitForChildTerminal(pendingChild, 'pending group M child terminal after withdrawal')
    await waitFor('pending group tool absence', async () => {
      const probe = await b1Control(host, 'probe', { sessionId: pendingSession.sessionId })
      return Array.isArray(probe.toolNames) ? probe.toolNames as string[] : []
    }, names => !names.includes('mcp__b1scope__echo'), 120_000)

    const lost = await waitFor('opt-in handle contribution loss', () => optIn.snapshot(), result => {
      return result.kind === 'stale' && result.code === 'NATIVE_CONTRIBUTION_LOST'
    })
    expect(lost.kind).toBe('stale')
    await waitFor('both owned observers receive one stale terminal', () => observed, kinds => {
      return kinds.filter(kind => kind === 'snapshot:stale').length === 1
        && kinds.filter(kind => kind === 'subagents:stale').length === 1
    }, 30_000)
    offSnapshot()
    offSubagents()
    await reentrantClose
    const dispatchNonce = `pr4c5a2-${randomUUID().slice(0, 8)}`
    const eventsBeforeStalePrompt = (scene.sessionEvents(a.sessionId) ?? []).length
    const stalePrompt = await optIn.prompt({ content: [{ type: 'text', text: `B1_PLAIN_A ${dispatchNonce}` }] })
    expect(stalePrompt.kind, 'a lost opt-in handle refuses a future operation').toBe('stale')
    expect((scene.sessionEvents(a.sessionId) ?? []).slice(eventsBeforeStalePrompt)
      .some(event => JSON.stringify(event).includes(dispatchNonce)), 'the stale prompt dispatches nothing').toBe(false)
    expect(ok(client.status(), 'root status after facade withdrawal').sessionAccess, 'the root generation stays current').toBe('current')
    const siblingNonce = `pr4c5b-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, sibling, `B1_PLAIN_A ${siblingNonce}`, 'A: sibling after facade withdrawal')
    expect((await waitB1ModelRecord(host, a.sessionId, 'B1_PLAIN_A', siblingNonce, 'A: sibling facts'))
      .nativeSystemPrompt?.markers, 'the sibling turn has no lost append').toEqual({ a: 0, b: 0 })
    // A real forwarded Approval after the loss must bind to the CURRENT sibling,
    // never to the still-settling stale opt-in handle.
    const approvalNonce = `pr4c5-approval-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, sibling, `B1_APPROVAL_A ${approvalNonce}`, 'A: approval after loss')
    expect(approvals, 'the live sibling receives the forwarded Approval').toBe(1)
    const freshOptIn = await client.openSession(a.sessionId, { systemPromptAppend: PR4_S_B_MARKER })
    expect(freshOptIn.kind, 'a withdrawn facade cannot publish a new opt-in handle').not.toBe('ok')
    assert(freshOptIn.kind !== 'ok')
    expect(freshOptIn.code, 'the withdrawn descriptor is not misclassified as an old-Host missing route').not.toBe('NATIVE_CONTRIBUTION_UNSUPPORTED')
    const plain = ok(await client.openSession(a.sessionId), 'a plain handle still opens after facade withdrawal')
    await waitForChildTerminal(withdrawnChild, 'MCP child exit after facade withdrawal')
    await waitFor('MCP tool absence after facade withdrawal', async () => {
      const probe = await b1Control(host, 'probe', { sessionId: a.sessionId })
      return Array.isArray(probe.toolNames) ? probe.toolNames as string[] : []
    }, names => !names.includes('mcp__b1scope__echo'), 120_000)

    // The ACP-owned M on B was acquired BEFORE the Native facade withdrawal;
    // its later turn proves the independent exact-Agent owner still works.
    const acpNonce = `pr4c5d-${randomUUID().slice(0, 8)}`
    const acpPrompt = await acp.request('session/prompt', {
      sessionId: b.sessionId,
      prompt: [{ type: 'text', text: `B1_ECHO_A ${acpNonce}` }],
    }, 180_000)
    expect(acpPrompt.result?.stopReason, 'the independent ACP turn settles').toBe('end_turn')
    await waitForDurableToolResult(scene, b.sessionId, 'mcp__b1scope__echo', acpNonce)
    await acp.request('session/close', { sessionId: b.sessionId })
    await plain.close()
    await sibling.close()
    await client.close()
  } finally {
    try { await acp?.close() } catch { /* carrier already gone */ }
    for (const client of clients.reverse()) {
      try { await client.close() } catch { /* already closed */ }
    }
    if (qualification !== undefined) {
      try { await scene.signalEntry(qualification, 'SIGTERM') } catch { /* already gone */ }
      try { await scene.finishEntry(qualification) } catch { /* already gone */ }
    }
    restoreEnv()
    await scene.dispose()
  }
})

test('Agent disposal stales its opt-in handle, retires the exact M set and admits a fresh Agent', { timeout: PR4_TIMEOUT_MS }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  const clients: NativeClient[] = []
  let host: SplitProcessHostHandle | undefined
  try {
    const { attach } = await loadInstalledNative(scene)
    host = await startPr4B1Host(scene)
    const client = await attachInstalled(scene, host, attach)
    clients.push(client)
    await b1Control(host, 'agent-capture-start')
    const a = await createPr4WorkspaceSession(scene, client, 'c6-a')
    const proof = join(host.workloadRoot!, 'b1-c6-server.jsonl')
    const optIn = ok(await client.openSession(a.sessionId, {
      systemPromptAppend: PR4_S_A_MARKER,
      mcpServers: [b1ServerDeclaration(host, 'b1scope', `pr4c6-${randomUUID().slice(0, 8)}`, proof)],
    }), 'A: opt-in S+M')
    const nonce = `pr4c6a-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, optIn, `B1_ECHO_A ${nonce}`, 'A: echo before disposal')
    const facts = await waitB1ModelRecord(host, a.sessionId, 'B1_ECHO_A', nonce, 'A: scoped facts')
    expect(facts.hasEchoTool, 'the opt-in M is live before disposal').toBe(true)
    const disposedChild = await childKernelIdentityFromProof(proof)

    const observedKinds: string[] = []
    const stopObserving = optIn.subscribe(result => {
      observedKinds.push(`${result.kind}:${'code' in result ? String(result.code) : ''}`)
    })
    const disposed = await b1Control(host, 'agent-dispose', { sessionId: a.sessionId })
    expect(disposed.ok, 'the exact Agent terminal was committed').toBe(true)
    expect(disposed.officialHandle, 'the terminal goes through the real AgentHandle disposer').toBe(true)
    expect(disposed.liveAfter, 'the official registry no longer exposes the Agent').toBe(false)
    await waitFor('handle terminal publication', () => observedKinds, kinds => {
      return kinds.includes('stale:NATIVE_CONTRIBUTION_LOST')
    }, 30_000)
    stopObserving()
    // The LOST terminal is asserted on the published observer above; a later
    // snapshot can also see the settled handle's binding-stale report.
    const lost = await waitFor('opt-in handle after Agent disposal', () => optIn.snapshot(), result => {
      return result.kind === 'stale'
    })
    expect(lost.kind).toBe('stale')
    expect(ok(await client.status(), 'root status after Agent disposal').sessionAccess,
      'the root Session access is unaffected').toBe('current')
    await waitForChildTerminal(disposedChild, 'MCP child exit after Agent disposal')

    const successorSession = await createPr4WorkspaceSession(scene, client, 'c6-successor')
    const successorProof = join(host.workloadRoot!, 'b1-c6-successor.jsonl')
    const successor = ok(await client.openSession(successorSession.sessionId, {
      systemPromptAppend: PR4_S_B_MARKER,
      mcpServers: [b1ServerDeclaration(host, 'b1scope', `pr4c6c-${randomUUID().slice(0, 8)}`, successorProof)],
    }), 'successor: opt-in S+M on a fresh Agent')
    const successorNonce = `pr4c6b-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, successorSession.sessionId, successor, `B1_ECHO_A ${successorNonce}`, 'successor: echo')
    const successorFacts = await waitB1ModelRecord(host, successorSession.sessionId, 'B1_ECHO_A', successorNonce, 'successor: facts')
    expect(successorFacts.hasEchoTool, 'the successor Agent owns its own scoped MCP set').toBe(true)
    expect(successorFacts.nativeSystemPrompt?.markers, 'the successor append is the exact new Agent section').toEqual({ a: 0, b: 1 })
    await successor.close()
    await client.close()
    clients.pop()
    await b1Control(host, 'agent-capture-stop')
    const exit = await scene.stopHost(host)
    host = undefined
    expect(exit.code, 'the Host stops cleanly after the real Agent disposal').toBe(0)
  } finally {
    for (const client of clients.reverse()) {
      await client.close()
    }
    if (host !== undefined && !host.exited) {
      await b1Control(host, 'agent-capture-stop')
      await scene.stopHost(host)
    }
    restoreEnv()
    await scene.dispose()
  }
})

test('Host stop quiesces an active scoped MCP set without leaving a child or tool', { timeout: PR4_TIMEOUT_MS }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  const clients: NativeClient[] = []
  let host: SplitProcessHostHandle | undefined
  let holdGate: string | undefined
  try {
    const { attach } = await loadInstalledNative(scene)
    host = await startPr4B1Host(scene)
    const client = await attachInstalled(scene, host, attach)
    clients.push(client)
    const a = await createPr4WorkspaceSession(scene, client, 'c7-a')
    const proof = join(host.workloadRoot!, 'b1-c7-server.jsonl')
    const holdArm = join(host.workloadRoot!, 'b1-c7-hold.arm')
    const holdRelease = join(host.workloadRoot!, 'b1-c7-hold.release')
    holdGate = holdRelease
    const optIn = ok(await client.openSession(a.sessionId, {
      mcpServers: [b1ServerDeclaration(host, 'b1scope', `pr4c7-${randomUUID().slice(0, 8)}`, proof, [
        { name: 'B0_HOLD_ARM', value: holdArm },
        { name: 'B0_HOLD_RELEASE', value: holdRelease },
      ])],
    }), 'A: active scoped M before Host stop')
    const nonce = `pr4c7a-${randomUUID().slice(0, 8)}`
    accepted(await optIn.prompt({ content: [{ type: 'text', text: `B1_HOLD_A ${nonce}` }] }), 'A: held prompt accepted')
    await waitFor('active MCP tool call before Host stop', () => readJsonLines(proof), records => {
      return records.some(record => record.kind === 'tools/call')
    })
    writeFileSync(holdArm, 'armed\n', { mode: 0o600 })
    const activeChild = await childKernelIdentityFromProof(proof)
    // The Host is stopped while the real MCP tool is still held and the turn is
    // live; the official driver must settle without waiting for this test gate.
    const exit = await scene.stopHost(host)
    host = undefined
    expect(exit, 'the Host stop settles through the official driver').toMatchObject({ code: 0 })
    await waitForChildTerminal(activeChild, 'MCP child exit after Host stop')
    await client.close()
    clients.pop()
  } finally {
    if (holdGate !== undefined) {
      try { writeFileSync(holdGate, 'release\n', { mode: 0o600 }) } catch { /* already gone */ }
    }
    for (const client of clients.reverse()) {
      try { await client.close() } catch { /* already closed */ }
    }
    if (host !== undefined && !host.exited) await scene.stopHost(host)
    restoreEnv()
    await scene.dispose()
  }
})

test('carrier loss stales the old root and its opt-in handle while one Host retirement owner survives to the successor', { timeout: PR4_TIMEOUT_MS }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  const clients: NativeClient[] = []
  let acp: AcpRawPeer | undefined
  let qualification: Awaited<ReturnType<SplitProcessScene['startQualificationClients']>>[number] | undefined
  let mux: Awaited<ReturnType<typeof installNativeMuxControl>> | undefined
  try {
    const { attach, entry } = await loadInstalledNative(scene)
    const host = await startPr4B1Host(scene)
    const origin = defined(host.ready.localHost.origin, 'Host origin')
    mux = await installNativeMuxControl(entry, origin, { observeEndpoints: ['piTuiNativeContributions/holdMcp'] })
    const client = await attachInstalled(scene, host, attach)
    clients.push(client)
    const a = await createPr4WorkspaceSession(scene, client, 'c4-a')
    const proof = join(host.workloadRoot!, 'b1-c4-server.jsonl')
    const holdArm = join(host.workloadRoot!, 'b1-c4-hold.arm')
    const holdRelease = join(host.workloadRoot!, 'b1-c4-hold.release')
    const optIn = ok(await client.openSession(a.sessionId, {
      mcpServers: [b1ServerDeclaration(host, 'b1scope', `pr4c4-${randomUUID().slice(0, 8)}`, proof, [
        { name: 'B0_HOLD_ARM', value: holdArm },
        { name: 'B0_HOLD_RELEASE', value: holdRelease },
      ])],
    }), 'A: M with hold tool')
    const holdNonce = `pr4c4a-${randomUUID().slice(0, 8)}`
    const heldPrompt = accepted(await optIn.prompt({ content: [{ type: 'text', text: `B1_HOLD_A ${holdNonce}` }] }), 'A: held prompt accepted')
    await waitFor('held MCP tool call', () => readJsonLines(proof), records => records.some(record => record.kind === 'tools/call'))
    const heldChild = await childKernelIdentityFromProof(proof)
    // The first carrier gap: the old root generation is lost; the Server slot is
    // still held by the live retirement obligation.
    mux.terminate()
    await waitFor('old root generation expiry', () => client.status(), result => {
      return result.kind === 'ok' && result.value.sessionAccess === 'expired'
    })
    const stale = await waitFor('old opt-in handle stale after carrier loss', () => optIn.snapshot(), result => {
      return result.kind === 'stale'
    })
    expect(stale.kind).toBe('stale')
    await client.close()
    clients.pop()
    const fresh = await attachInstalled(scene, host, attach)
    clients.push(fresh)
    // A retirement still owns the exact Agent: another ingress cannot reserve
    // the same kind while the held turn keeps the set alive.
    qualification = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    await scene.acpAccess(qualification, true)
    acp = new AcpRawPeer(await scene.openAcpRaw(host))
    await acp.initialize()
    const conflict = await acp.request('session/resume', {
      sessionId: a.sessionId,
      cwd: a.cwd,
      mcpServers: [b1ServerDeclaration(host, 'b1other', `pr4c4b-${randomUUID().slice(0, 8)}`,
        join(host.workloadRoot!, 'b1-c4-conflict.jsonl'))],
    })
    expect(conflict.error?.data?.code, 'the retiring exact-Agent set stays exclusive').toBe('LOCAL_ACP_MCP_AGENT_BUSY')
    const nativeConflictProof = join(host.workloadRoot!, 'b1-c4-native-conflict.jsonl')
    const nativeConflict = await fresh.openSession(a.sessionId, {
      mcpServers: [b1ServerDeclaration(host, 'b1other', `pr4c4e-${randomUUID().slice(0, 8)}`, nativeConflictProof)],
    })
    expect(nativeConflict.kind, 'the Native facade also refuses the retiring exact Agent').toBe('unavailable')
    assert(nativeConflict.kind === 'unavailable')
    expect(nativeConflict.code, 'the Native retiring conflict uses the fixed public code').toBe('NATIVE_CONTRIBUTION_CONFLICT')
    expect(readJsonLines(nativeConflictProof), 'the refused retiring Native M starts no child').toHaveLength(0)
    // Release the held tool; the requestId -> durable user/message -> exact
    // turn/end join is the existing terminal authority, not a raceable cursor.
    writeFileSync(holdArm, 'armed\n', { mode: 0o600 })
    writeFileSync(holdRelease, 'release\n', { mode: 0o600 })
    await waitForPromptTerminal(scene, a.sessionId, heldPrompt.requestId, 'held prompt')
    await waitForDurableToolResult(scene, a.sessionId, 'mcp__b1scope__hold', holdNonce)
    await waitForChildTerminal(heldChild, 'held MCP child terminal after release')
    await waitFor('retired MCP tool absence', async () => {
      const probe = await b1Control(host!, 'probe', { sessionId: a.sessionId })
      return Array.isArray(probe.toolNames) ? probe.toolNames as string[] : []
    }, names => !names.includes('mcp__b1scope__echo'), 120_000)
    // The SAME exact Agent admits a fresh M set after the confirmed retirement;
    // a new Session would not prove the old reservation was released.
    const successorProof = join(host.workloadRoot!, 'b1-c4-successor.jsonl')
    const successor = ok(await fresh.openSession(a.sessionId, {
      mcpServers: [b1ServerDeclaration(host, 'b1scope', `pr4c4c-${randomUUID().slice(0, 8)}`, successorProof)],
    }), 'same A: successor M after the confirmed retirement')
    const nonce = `pr4c4d-${randomUUID().slice(0, 8)}`
    await promptAndSettle(scene, a.sessionId, successor, `B1_ECHO_A ${nonce}`, 'same A: echo')
    expect((await waitB1ModelRecord(host, a.sessionId, 'B1_ECHO_A', nonce, 'same A: facts')).hasEchoTool).toBe(true)
    await successor.close()
    await fresh.close()
    clients.pop()
    expect(heldPrompt.requestId.length).toBeGreaterThan(0)
  } finally {
    try { mux?.dispose() } catch { /* patched prototype already restored */ }
    try { await acp?.close() } catch { /* carrier already gone */ }
    for (const client of clients.reverse()) {
      try { await client.close() } catch { /* already closed */ }
    }
    if (qualification !== undefined) {
      try { await scene.signalEntry(qualification, 'SIGTERM') } catch { /* already gone */ }
      try { await scene.finishEntry(qualification) } catch { /* already gone */ }
    }
    restoreEnv()
    await scene.dispose()
  }
})

async function loadNativeEntryForTest(scene: SplitProcessScene): Promise<string> {
  // Resolve the INSTALLED PUBLIC subpath through its package exports, not an
  // internal dist path. The three new cases then exercise the bare consumer.
  const profileRequire = createRequire(join(scene.installation.profileDir, 'package.json'))
  const nativeEntry = profileRequire.resolve('@xmoon76/dsh-pi-tui/native-client')
  expect(existsSync(nativeEntry), `installed bare Native entry is absent: ${nativeEntry}`).toBe(true)
  ;({ attachNativeClient } = await import(pathToFileURL(nativeEntry).href) as {
    attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
  })
  return nativeEntry
}

async function lifecycleAction(
  host: SplitProcessHostHandle,
  action: Record<string, unknown>,
  expectedKind: string,
  label: string,
): Promise<Record<string, any>> {
  const control = host.lifecycleControlPath
  expect(typeof control, `${label}: lifecycle control path`).toBe('string')
  const requestId = randomUUID()
  writeFileSync(join(control!, `${expectedKind}-${requestId}.json`), JSON.stringify({ ...action, requestId }), {
    mode: 0o600,
    flag: 'wx',
  })
  try {
    return await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === expectedKind && event.requestId === requestId,
      `${label}: Host lifecycle action`)
  } catch (error) {
    const recent = fixtureHelpers.readC1WorkEvents(host.workloadRoot!).slice(-30)
    throw new Error(`${label}: lifecycle action ${expectedKind} did not settle; recent=${JSON.stringify(recent)}`, { cause: error })
  }
}

test('delivers optional interaction identities to the exact session', { timeout: 900_000 }, async () => {
  const scene = await createSplitProcessScene()
  const previousEnv = { HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME, SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR }
  try {
    process.env.HOME = scene.installation.base.env.HOME
    process.env.DSH_HOME = scene.installation.dshHome
    process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
    await loadNativeEntryForTest(scene)

    // Real legacy (keyless) blocking Question: the optional official callId is
    // absent, yet the ordinary invocation is claimed and answerable.
    {
      const host = await scene.startHost({ scenario: 'question' })
      let client: NativeClient | undefined
      try {
        const requests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
        const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
        let session: NativeSession | undefined
        client = await attach(scene, host, { onQuestion: async request => {
          requests.push(request)
          request.signal?.addEventListener('abort', () => { void session?.close() }, { once: true })
          return await withAbort(gate.promise, request.signal)
        } })
        const created = await createSession(scene, client, 'interaction-keyless-question')
        session = created.session
        const sessionId = created.sessionId
        accepted(await session.prompt({ content: [{ type: 'text', text: 'interaction keyless question' }] }), 'keyless Question prompt')
        const request = defined(await waitFor('keyless Question callback', () => requests[0], value => value !== undefined), 'keyless Question callback')
        expect(request.callId, 'a keyless Question callback omits the optional callId').toBeUndefined()
        const hostRequest = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-request' && event.sessionId === sessionId,
          'keyless Host question-request')
        expect(hostRequest.callId, 'the real legacy Host request omits callId').toBeUndefined()
        expect(ok(await client.status(), 'keyless Question pending status').pendingInteractions).toBe(1)
        gate.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
        const settled = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-settled' && event.sessionId === sessionId,
          'keyless Host settlement')
        expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
        const call = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
          'keyless question tool/call')
        const result = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data?.callId,
          'keyless question tool/result')
        expect(result.data?.message?.isError, 'the keyless Native answer must satisfy the official tool').not.toBe(true)
        await waitForTurnEnd(scene, sessionId, Number(nearestTurnStart(durableEvents(scene, sessionId), call).data?.turn), 'keyless question turn/end')
        await waitFor('keyless pending after settlement', () => ok(client!.status(), 'keyless settled status').pendingInteractions,
          pending => pending === 0)
        await session.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }

    // Real keyless Approval: the exact invocation reaches the Native consumer
    // without a synthesized callId and the official audit/marker settle it.
    {
      const host = await scene.startHost({ scenario: 'approval-allow', keylessApproval: true })
      let client: NativeClient | undefined
      try {
        const requests: Array<Parameters<NonNullable<NativeAttachOptions['onApproval']>>[0]> = []
        const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onApproval']>>>>()
        client = await attach(scene, host, { onApproval: async request => {
          requests.push(request)
          return await withAbort(gate.promise, request.signal)
        } })
        const { sessionId, session } = await createSession(scene, client, 'interaction-keyless-approval')
        accepted(await session.prompt({ content: [{ type: 'text', text: 'interaction-keyless-approval' }] }), 'keyless Approval prompt')
        const request = defined(await waitFor('keyless Approval callback', () => requests[0], value => value !== undefined), 'keyless Approval callback')
        expect(request.callId, 'a keyless Approval callback omits the optional callId').toBeUndefined()
        expect(ok(await client.status(), 'keyless Approval pending status').pendingInteractions).toBe(1)
        gate.resolve('allowed-once')
        const asked = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'approval/asked',
          'keyless approval/asked')
        const decided = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'approval/decided' && event.data?.id === asked.data?.id,
          'keyless approval/decided')
        expect(decided.data?.outcome).toBe('allowed-once')
        const probeCall = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'interaction_approval_probe',
          'keyless approval tool/call')
        const result = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === probeCall.data?.callId,
          'keyless approval tool/result')
        expect(result.data?.message?.isError).not.toBe(true)
        expect(existsSync(join(host.workloadRoot!, 'interaction-approval.marker'))).toBe(true)
        await waitFor('keyless Approval pending after settlement', () => ok(client!.status(), 'keyless Approval settled status').pendingInteractions,
          pending => pending === 0)
        await session.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }

    // Existing keyed positive control: the real callId remains exact.
    {
      const host = await scene.startHost({ scenario: 'question', officialKeyedQuestion: true })
      let client: NativeClient | undefined
      try {
        let request: Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0] | undefined
        const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
        client = await attach(scene, host, { onQuestion: async incoming => {
          request = incoming
          return await withAbort(gate.promise, incoming.signal)
        } })
        const { sessionId, session } = await createSession(scene, client, 'interaction-keyed-question')
        accepted(await session.prompt({ content: [{ type: 'text', text: 'interaction keyed question acp-question-blocking' }] }), 'keyed Question prompt')
        const received = defined(await waitFor('keyed Question callback', () => request, value => value !== undefined), 'keyed Question callback')
        expect(received.callId).toBeTypeOf('string')
        const hostRequest = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-request' && event.sessionId === sessionId,
          'keyed Host question-request')
        expect(hostRequest.callId).toBe(received.callId)
        gate.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-settled' && event.sessionId === sessionId,
          'keyed Host settlement')
        await waitFor('keyed pending after settlement', () => ok(client!.status(), 'keyed settled status').pendingInteractions,
          pending => pending === 0)
        await session.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }

    // Two independent real Sessions may legally use the same official
    // Question callId. Each invocation is owned by its own Session/binding;
    // neither is suppressed by a global callId set.
    {
      const host = await scene.startHost({ scenario: 'question', sharedQuestionKey: true })
      let client: NativeClient | undefined
      try {
        const requests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
        const gates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>>> = []
        client = await attach(scene, host, { onQuestion: async request => {
          requests.push(request)
          const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
          gates.push(gate)
          return await withAbort(gate.promise, request.signal)
        } })
        const a = await createSession(scene, client, 'interaction-shared-key-a')
        const b = await createSession(scene, client, 'interaction-shared-key-b')
        accepted(await a.session.prompt({ content: [{ type: 'text', text: 'interaction shared key acp-question-blocking' }] }), 'shared-key A prompt')
        accepted(await b.session.prompt({ content: [{ type: 'text', text: 'interaction shared key acp-question-blocking' }] }), 'shared-key B prompt')
        const two = defined(await waitFor('two shared-key callbacks', () => requests.length >= 2 ? requests.slice(0, 2) : undefined,
          value => value !== undefined), 'two shared-key callbacks')
        const sharedCallId = String(two[0]!.callId)
        expect(sharedCallId.length).toBeGreaterThan(0)
        expect(two[1]!.callId).toBe(sharedCallId)
        expect(two[0]!.sessionId).not.toBe(two[1]!.sessionId)
        expect(ok(await client.status(), 'shared-key pending status').pendingInteractions).toBe(2)
        const aRequest = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-request' && event.sessionId === a.sessionId,
          'shared-key A Host request')
        const bRequest = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-request' && event.sessionId === b.sessionId,
          'shared-key B Host request')
        expect(String(aRequest.callId)).toBe(sharedCallId)
        expect(String(bRequest.callId)).toBe(sharedCallId)
        const [gateA, gateB] = gates
        gateA!.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
        gateB!.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-settled' && event.sessionId === a.sessionId, 'shared-key A settlement')
        await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-settled' && event.sessionId === b.sessionId, 'shared-key B settlement')
        await waitFor('shared-key pending zero', () => ok(client!.status(), 'shared-key final status').pendingInteractions, pending => pending === 0)
        await a.session.close()
        await b.session.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }

    // Genuine current callback failures still fail closed: a current throw
    // must produce one Host failure and must not be retried or swallowed.
    {
      const host = await scene.startHost({ scenario: 'question' })
      let client: NativeClient | undefined
      try {
        let calls = 0
        client = await attach(scene, host, { onQuestion: async () => {
          calls += 1
          throw new Error('interaction-question-genuine-failure')
        } })
        const { sessionId, session } = await createSession(scene, client, 'interaction-question-failure')
        accepted(await session.prompt({ content: [{ type: 'text', text: 'interaction keyless question' }] }), 'failure Question prompt')
        const result = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.isError === true,
          'genuine Question failure tool/result', 60_000)
        expect(JSON.stringify(result.data)).toContain('interaction-question-genuine-failure')
        expect(calls, 'a current callback failure is invoked once').toBe(1)
        await waitFor('failure Question pending zero', () => ok(client!.status(), 'failure Question status').pendingInteractions,
          pending => pending === 0)
        await session.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }

    // An invalid current Approval outcome is a genuine callback failure, not a
    // local withdrawal: fail closed once, with no marker and no retry.
    {
      const host = await scene.startHost({ scenario: 'approval-allow', keylessApproval: true })
      let client: NativeClient | undefined
      try {
        let calls = 0
        client = await attach(scene, host, { onApproval: async () => {
          calls += 1
          return 'bogus' as never
        } })
        const { sessionId, session } = await createSession(scene, client, 'interaction-approval-invalid')
        accepted(await session.prompt({ content: [{ type: 'text', text: 'interaction-keyless-approval' }] }), 'invalid Approval prompt')
        const outcome = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'interaction-approval-outcome' && event.sessionId === sessionId,
          'invalid Approval Host outcome', 60_000)
        expect(outcome.outcome, 'an invalid Approval answer cannot be allowed').not.toBe('allowed-once')
        const toolCall = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'interaction_approval_probe',
          'invalid Approval tool/call')
        await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === toolCall.data?.callId,
          'invalid Approval tool/result')
        expect(calls, 'an invalid current Approval answer is invoked once').toBe(1)
        expect(existsSync(join(host.workloadRoot!, 'interaction-approval.marker'))).toBe(false)
        await waitFor('invalid Approval pending zero', () => ok(client!.status(), 'invalid Approval status').pendingInteractions,
          pending => pending === 0)
        await session.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }

    // A real delegated child Question is refused by the official Host path;
    // it never becomes a Native root callback and its tool result is an error.
    {
      const host = await scene.startHost({ scenario: 'child', interactionChildFork: true })
      let client: NativeClient | undefined
      try {
        const questionRequests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
        client = await attach(scene, host, { onQuestion: async request => {
          questionRequests.push(request)
          return { answers: [{ id: 'c1-question', selected: ['Proceed'] }] }
        } })
        const parent = await createSession(scene, client, 'interaction-child-question')
        const seed = accepted(await parent.session.prompt({
          content: [{ type: 'text', text: 'interaction-child-seed child-question' }],
        }), 'child question parent seed')
        await waitForPromptTerminal(scene, parent.sessionId, seed.requestId, 'child question parent seed')
        const views: Array<{ kind: string; value?: NativeSubagentSnapshot }> = []
        const off = parent.session.observeSubagents(result => { views.push(result as any) })
        try {
          accepted(await parent.session.prompt({
            content: [{ type: 'text', text: 'interaction-child-question-fork child-question' }],
          }), 'child question parent fork')
          const childView = await waitFor('delegated child for Question refusal', () => views.at(-1),
            value => value?.kind === 'ok'
              && (value.value?.descendants ?? []).some(entry => entry.kind === 'child' && entry.parentId === parent.sessionId),
            120_000)
          const child = defined(childView?.value?.descendants.find(entry =>
            entry.kind === 'child' && entry.parentId === parent.sessionId), 'delegated Question child')
          assert(child.kind === 'child')
          const call = await scene.waitForSessionEvent(child.id, 0,
            event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
            'delegated child question tool/call', 60_000)
          const result = await scene.waitForSessionEvent(child.id, 0,
            event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data?.callId,
            'delegated child question tool/result', 60_000)
          expect(result.data?.message?.isError, 'the delegated child Question is refused').toBe(true)
          expect(JSON.stringify(result.data?.message?.content)).toContain(
            'human interaction is unavailable while the calling agent is owned by another live agent',
          )
          expect(questionRequests.map(request => ({
            sessionId: request.sessionId,
            callId: request.callId,
            timed: request.timed,
          })), 'a refused delegated Question never reaches the Native root callback').toEqual([])
          await scene.waitForSessionEvent(child.id, 0, event => event.type === 'turn/end', 'delegated Question child turn/end')
        } finally {
          off()
        }
        await parent.session.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }

    // Exact delegated child: the default delegated policy rejects the keyed
    // approval with no waterfall/callback; an explicit ask policy then offers
    // it only to the exact child handle, never to the open parent handles.
    {
      const host = await scene.startHost({ scenario: 'child', holdChild: true, interactionChildFork: true })
      let client: NativeClient | undefined
      let childHandle: NativeSession | undefined
      try {
        const approvalRequests: Array<Parameters<NonNullable<NativeAttachOptions['onApproval']>>[0]> = []
        const gates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onApproval']>>>>>> = []
        client = await attach(scene, host, { onApproval: async request => {
          approvalRequests.push(request)
          const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onApproval']>>>>()
          gates.push(gate)
          return await withAbort(gate.promise, request.signal)
        } })
        const neverParent = await createSession(scene, client, 'interaction-child-never')
        const neverSeed = accepted(await neverParent.session.prompt({
          content: [{ type: 'text', text: 'interaction-child-seed never' }],
        }), 'never parent seed')
        await waitForPromptTerminal(scene, neverParent.sessionId, neverSeed.requestId, 'never parent seed')
        const neverForkIndex = fixtureHelpers.readC1WorkEvents(host.workloadRoot!).length
        accepted(await neverParent.session.prompt({
          content: [{ type: 'text', text: 'interaction-child-fork never' }],
        }), 'never parent fork')
        const neverHeld = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'interaction-child-held',
          'never child held', 120_000)
        const neverChildId = String(neverHeld.sessionId)
        const neverInfo = ok(await client.readSessionInfo(neverChildId), 'never child header')
        expect(neverInfo.isSeeded).toBe(true)
        expect(neverInfo.parentSessionId).toBe(neverParent.sessionId)
        expect(neverInfo.delegationDepth).toBe(1)
        writeFileSync(host.childReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const neverOutcome = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'interaction-approval-outcome' && event.sessionId === neverChildId,
          'never child approval outcome', 120_000)
        expect(neverOutcome.outcome, 'the default delegated child policy rejects').toBe('rejected')
        expect(approvalRequests.filter(request => request.sessionId === neverChildId)).toHaveLength(0)
        expect(existsSync(join(host.workloadRoot!, 'interaction-approval.marker'))).toBe(false)
        await scene.waitForSessionEvent(neverChildId, 0,
          event => event.type === 'turn/end',
          'never child turn/end')
        await neverParent.session.close()

        const askParent = await createSession(scene, client, 'interaction-child-ask')
        const askSeed = accepted(await askParent.session.prompt({
          content: [{ type: 'text', text: 'interaction-child-seed ask' }],
        }), 'ask parent seed')
        await waitForPromptTerminal(scene, askParent.sessionId, askSeed.requestId, 'ask parent seed')
        unlinkSync(host.childReleasePath!)
        const askForkIndex = fixtureHelpers.readC1WorkEvents(host.workloadRoot!).length
        accepted(await askParent.session.prompt({
          content: [{ type: 'text', text: 'interaction-child-fork ask' }],
        }), 'ask parent fork')
        const askHeld = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'interaction-child-held' && event.sessionId !== neverChildId,
          'ask child held', 120_000)
        const askChildId = String(askHeld.sessionId)
        const askInfo = ok(await client.readSessionInfo(askChildId), 'ask child header')
        expect(askInfo.isSeeded).toBe(true)
        expect(askInfo.parentSessionId).toBe(askParent.sessionId)
        const policy = await lifecycleAction(host, { action: 'interaction-child-ask', sessionId: askChildId },
          'interaction-child-ask', 'set exact child ask policy')
        expect(policy.policy).toBe('ask')
        writeFileSync(host.childReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
        const asked = await scene.waitForSessionEvent(askChildId, 0,
          event => event.type === 'approval/asked',
          'exact child approval/asked', 60_000)
        const exactCallId = String(asked.data?.callId)
        expect(exactCallId.length).toBeGreaterThan(0)
        expect(approvalRequests.filter(request => request.sessionId === askChildId),
          'the parent handles must not receive the child approval').toHaveLength(0)
        expect(ok(await client.status(), 'exact child pending status').pendingInteractions).toBe(1)
        childHandle = ok(await client.openSession(askChildId), 'open exact child handle')
        const offered = defined(await waitFor('exact child approval callback', () => approvalRequests.find(request =>
          request.sessionId === askChildId), value => value !== undefined, 60_000), 'exact child approval callback')
        expect(offered.callId).toBe(exactCallId)
        expect(approvalRequests.every(request => request.sessionId === askChildId),
          'only the exact child session may be offered').toBe(true)
        const childGate = defined(gates[approvalRequests.indexOf(offered)], 'exact child approval gate')
        childGate.resolve('allowed-once')
        const childOutcome = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'interaction-approval-outcome' && event.sessionId === askChildId,
          'exact child approval outcome', 60_000)
        expect(childOutcome.outcome).toBe('allowed-once')
        const decided = await scene.waitForSessionEvent(askChildId, 0,
          event => event.type === 'approval/decided' && event.data?.id === asked.data?.id,
          'exact child approval/decided')
        expect(decided.data?.outcome).toBe('allowed-once')
        const result = await scene.waitForSessionEvent(askChildId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === exactCallId,
          'exact child approval tool/result')
        expect(result.data?.message?.isError).not.toBe(true)
        expect(existsSync(join(host.workloadRoot!, 'interaction-approval.marker'))).toBe(true)
        await scene.waitForSessionEvent(askChildId, 0,
          event => event.type === 'turn/end',
          'exact child turn/end')
        await childHandle.close()
        childHandle = undefined
        await askParent.session.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await childHandle?.close()
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }
  } finally {
    if (previousEnv.HOME === undefined) delete process.env.HOME
    else process.env.HOME = previousEnv.HOME
    if (previousEnv.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousEnv.DSH_HOME
    if (previousEnv.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = previousEnv.SPLIT_PROCESS_DSH_ANCHOR
    await scene.dispose()
  }
})

test('preserves official interactions across session handle withdrawal', { timeout: 900_000 }, async () => {
  const scene = await createSplitProcessScene()
  const previousEnv = { HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME, SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR }
  const originalFetch = globalThis.fetch
  const wireResults: Array<Record<string, any>> = []
  try {
    process.env.HOME = scene.installation.base.env.HOME
    process.env.DSH_HOME = scene.installation.dshHome
    process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
    const nativeEntry = await loadNativeEntryForTest(scene)

    // One live keyless Question attributed to the first exact handle. Closing
    // that handle withdraws only its local attempt; the same invocation is
    // re-offered to the same-binding sibling, and the late old answer is inert.
    {
      const host = await scene.startHost({ scenario: 'question' })
      const wireStart = wireResults.length
      let client: NativeClient | undefined
      let qMux: NativeMuxControl | undefined
      globalThis.fetch = async (input, init) => {
        if (methodOf(init) === '$events/result' && typeof init?.body === 'string') {
          try {
            const body = JSON.parse(init.body) as Record<string, any>
            const args = body?.payload?.args ?? body?.payload ?? {}
            wireResults.push({ eventId: args.eventId, clientId: args.clientId, outcome: args.outcome?.kind })
          } catch { /* the real carrier still receives the original bytes */ }
        }
        return await originalFetch(input, init)
      }
      try {
        qMux = await installNativeMuxControl(nativeEntry, defined(host.ready.localHost.origin, 'keyless withdrawal Host origin'), {
          observeEndpoints: ['$events'],
        })
        const requests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
        const gates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>>> = []
        client = await attach(scene, host, { onQuestion: async request => {
          requests.push(request)
          const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
          gates.push(gate)
          return gates.length === 1 ? await gate.promise : await withAbort(gate.promise, request.signal)
        } })
        const { sessionId, session } = await createSession(scene, client, 'withdrawal-question')
        const sibling = ok(await client.openSession(sessionId), 'open Question sibling')
        accepted(await session.prompt({ content: [{ type: 'text', text: 'interaction keyless question' }] }), 'withdrawal Question prompt')
        const first = defined(await waitFor('first withdrawal Question callback', () => requests[0], value => value !== undefined), 'first withdrawal Question callback')
        expect(first.callId).toBeUndefined()
        const hostRequest = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-request' && event.sessionId === sessionId,
          'withdrawal Host question-request')
        expect(hostRequest.callId).toBeUndefined()
        expect(ok(await client.status(), 'Question pending before withdrawal').pendingInteractions).toBe(1)
        await session.close()
        await waitFor('withdrawn Question signal aborted', () => first.signal?.aborted, aborted => aborted === true)
        const second = defined(await waitFor('successor Question callback', () => requests[1], value => value !== undefined), 'successor Question callback')
        expect(second.callId).toBeUndefined()
        expect(ok(await client.status(), 'Question pending while successor waits').pendingInteractions).toBe(1)
        const toolCall = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
          'withdrawal Question tool/call')
        gates[0]!.resolve({ answers: [{ id: 'c1-question', selected: ['Cancel'] }] })
        gates[1]!.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
        const settled = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-settled' && event.sessionId === sessionId,
          'successor Question settlement')
        expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
        const result = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === toolCall.data?.callId,
          'withdrawal Question tool/result')
        expect(result.data?.message?.isError).not.toBe(true)
        const keylessWire = wireResults.slice(wireStart)
        expect(keylessWire.filter(result => result.outcome === 'result')).toHaveLength(1)
        const ready = defined(await waitFor('keyless withdrawal $events ready', () => qMux!.rows().find(row =>
          row.value?.type === 'ready'), value => value !== undefined), 'keyless withdrawal $events ready')
        const waterfall = defined(await waitFor('keyless withdrawal $events waterfall', () => qMux!.rows().find(row =>
          row.value?.type === 'waterfall' && row.value.event === 'user-questions/request'), value => value !== undefined),
        'keyless withdrawal $events waterfall')
        expect(keylessWire[0]?.clientId, 'keyless result belongs to the ready client').toBe(ready.value.clientId)
        expect(keylessWire[0]?.eventId, 'keyless result belongs to the official waterfall').toBe(waterfall.value.eventId)
        expect(waterfall.value.agentId, 'the waterfall belongs to the exact Session').toBe(sessionId)
        expect(wireResults.filter(result => result.outcome === 'rejected'), 'the late withdrawn answer must not reject the invocation').toHaveLength(0)
        await waitFor('Question pending after successor answer', () => ok(client!.status(), 'Question final status').pendingInteractions,
          pending => pending === 0)
        await sibling.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        qMux?.dispose()
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }

    // No-successor branch: the only handle closes, the still-pending official
    // invocation is retained with no callback; a newly opened exact handle
    // receives that same invocation and settles it.
    {
      const host = await scene.startHost({ scenario: 'question' })
      let client: NativeClient | undefined
      try {
        const requests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
        const gates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>>> = []
        client = await attach(scene, host, { onQuestion: async request => {
          requests.push(request)
          const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
          gates.push(gate)
          return await withAbort(gate.promise, request.signal)
        } })
        const { sessionId, session } = await createSession(scene, client, 'withdrawal-no-successor')
        accepted(await session.prompt({ content: [{ type: 'text', text: 'interaction keyless question' }] }), 'no-successor prompt')
        const first = defined(await waitFor('no-successor first callback', () => requests[0], value => value !== undefined), 'no-successor first callback')
        await session.close()
        await waitFor('no-successor signal aborted', () => first.signal?.aborted, aborted => aborted === true)
        expect(requests, 'no eligible handle means no replacement callback').toHaveLength(1)
        expect(ok(await client.status(), 'no-successor pending status').pendingInteractions).toBe(1)
        const reopened = ok(await client.openSession(sessionId), 'reopen exact Session handle')
        const second = defined(await waitFor('no-successor reopened callback', () => requests[1], value => value !== undefined), 'no-successor reopened callback')
        expect(second.callId).toBeUndefined()
        gates[1]!.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
        const settled = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-settled' && event.sessionId === sessionId,
          'no-successor reopened settlement')
        expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
        await waitFor('no-successor pending zero', () => ok(client!.status(), 'no-successor final status').pendingInteractions,
          pending => pending === 0)
        await reopened.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }

    // Keyed Question withdrawal: the real callId stays exact across the local
    // attempt revoke and the sibling re-offer.
    {
      const host = await scene.startHost({ scenario: 'question', officialKeyedQuestion: true })
      let client: NativeClient | undefined
      try {
        const requests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
        const gates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>>> = []
        client = await attach(scene, host, { onQuestion: async request => {
          requests.push(request)
          const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
          gates.push(gate)
          return await withAbort(gate.promise, request.signal)
        } })
        const { sessionId, session } = await createSession(scene, client, 'withdrawal-keyed-question')
        const sibling = ok(await client.openSession(sessionId), 'open keyed Question sibling')
        accepted(await session.prompt({ content: [{ type: 'text', text: 'interaction keyed question acp-question-blocking' }] }), 'keyed withdrawal prompt')
        const first = defined(await waitFor('keyed first callback', () => requests[0], value => value !== undefined), 'keyed first callback')
        expect(first.callId).toBeTypeOf('string')
        const callId = String(first.callId)
        await session.close()
        await waitFor('keyed withdrawn signal', () => first.signal?.aborted, aborted => aborted === true)
        const second = defined(await waitFor('keyed successor callback', () => requests[1], value => value !== undefined), 'keyed successor callback')
        expect(second.callId).toBe(callId)
        expect(ok(await client.status(), 'keyed pending successor').pendingInteractions).toBe(1)
        gates[0]!.resolve({ answers: [{ id: 'c1-question', selected: ['Cancel'] }] })
        gates[1]!.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
        const settled = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-settled' && event.sessionId === sessionId,
          'keyed successor settlement')
        expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
        const toolCall = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
          'keyed withdrawal tool/call')
        const result = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === toolCall.data?.callId,
          'keyed withdrawal tool/result')
        expect(result.data?.message?.isError).not.toBe(true)
        await waitFor('keyed pending zero', () => ok(client!.status(), 'keyed final status').pendingInteractions, pending => pending === 0)
        await sibling.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }

    // Keyed Approval withdrawal: the ordinary official approval invocation is
    // re-offered with the same callId to the sibling; the late old reject is inert.
    {
      const host = await scene.startHost({ scenario: 'approval-allow' })
      let client: NativeClient | undefined
      try {
        const requests: Array<Parameters<NonNullable<NativeAttachOptions['onApproval']>>[0]> = []
        const gates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onApproval']>>>>>> = []
        client = await attach(scene, host, { onApproval: async request => {
          requests.push(request)
          const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onApproval']>>>>()
          gates.push(gate)
          return await withAbort(gate.promise, request.signal)
        } })
        const { sessionId, session } = await createSession(scene, client, 'withdrawal-keyed-approval')
        const sibling = ok(await client.openSession(sessionId), 'open keyed Approval sibling')
        accepted(await session.prompt({ content: [{ type: 'text', text: 'native approval allow' }] }), 'keyed approval withdrawal prompt')
        const first = defined(await waitFor('keyed Approval first callback', () => requests[0], value => value !== undefined), 'keyed Approval first callback')
        expect(first.callId).toBeTypeOf('string')
        const callId = String(first.callId)
        await session.close()
        await waitFor('keyed Approval withdrawn signal', () => first.signal?.aborted, aborted => aborted === true)
        const second = defined(await waitFor('keyed Approval successor callback', () => requests[1], value => value !== undefined), 'keyed Approval successor callback')
        expect(second.callId).toBe(callId)
        expect(ok(await client.status(), 'keyed Approval pending successor').pendingInteractions).toBe(1)
        gates[0]!.reject(new Error('withdrawn keyed approval late rejection'))
        gates[1]!.resolve('allowed-once')
        const asked = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'approval/asked' && event.data?.callId === callId,
          'keyed Approval asked')
        const decided = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'approval/decided' && event.data?.id === asked.data?.id,
          'keyed Approval decided')
        expect(decided.data?.outcome).toBe('allowed-once')
        const result = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === callId,
          'keyed Approval tool/result')
        expect(result.data?.message?.isError).not.toBe(true)
        expect(existsSync(join(host.workloadRoot!, 'approval-allow.marker'))).toBe(true)
        await waitFor('keyed Approval pending zero', () => ok(client!.status(), 'keyed Approval final status').pendingInteractions, pending => pending === 0)
        await sibling.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }

    // The same local-withdrawal contract for one real keyless Approval. The
    // sibling receives the still-pending official invocation and only its
    // allowed-once answer reaches the Host audit/marker.
    {
      const host = await scene.startHost({ scenario: 'approval-allow', keylessApproval: true })
      let client: NativeClient | undefined
      try {
        const requests: Array<Parameters<NonNullable<NativeAttachOptions['onApproval']>>[0]> = []
        const gates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onApproval']>>>>>> = []
        client = await attach(scene, host, { onApproval: async request => {
          requests.push(request)
          const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onApproval']>>>>()
          gates.push(gate)
          return gates.length === 1 ? await gate.promise : await withAbort(gate.promise, request.signal)
        } })
        const { sessionId, session } = await createSession(scene, client, 'withdrawal-approval')
        const sibling = ok(await client.openSession(sessionId), 'open Approval sibling')
        accepted(await session.prompt({ content: [{ type: 'text', text: 'interaction-keyless-approval' }] }), 'withdrawal Approval prompt')
        const first = defined(await waitFor('first withdrawal Approval callback', () => requests[0], value => value !== undefined), 'first withdrawal Approval callback')
        expect(first.callId).toBeUndefined()
        expect(ok(await client.status(), 'Approval pending before withdrawal').pendingInteractions).toBe(1)
        await session.close()
        await waitFor('withdrawn Approval signal aborted', () => first.signal?.aborted, aborted => aborted === true)
        const second = defined(await waitFor('successor Approval callback', () => requests[1], value => value !== undefined), 'successor Approval callback')
        expect(second.callId).toBeUndefined()
        expect(ok(await client.status(), 'Approval pending while successor waits').pendingInteractions).toBe(1)
        void gates[0]!.promise.catch(() => undefined)
        gates[0]!.reject(new Error('withdrawn approval late rejection'))
        gates[1]!.resolve('allowed-once')
        const asked = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'approval/asked',
          'withdrawal Approval asked')
        const decided = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'approval/decided' && event.data?.id === asked.data?.id,
          'withdrawal Approval decided')
        expect(decided.data?.outcome).toBe('allowed-once')
        const probeCall = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/call' && event.data?.name === 'interaction_approval_probe',
          'withdrawal Approval tool/call')
        const result = await scene.waitForSessionEvent(sessionId, 0,
          event => event.type === 'tool/result' && event.data?.message?.toolCallId === probeCall.data?.callId,
          'withdrawal Approval tool/result')
        expect(result.data?.message?.isError).not.toBe(true)
        expect(existsSync(join(host.workloadRoot!, 'interaction-approval.marker'))).toBe(true)
        await waitFor('Approval pending after successor answer', () => ok(client!.status(), 'Approval final status').pendingInteractions,
          pending => pending === 0)
        await sibling.close()
        await client.close()
        client = undefined
        await scene.stopHost(host)
      } finally {
        await client?.close()
        await scene.stopHost(host).catch(() => undefined)
      }
    }
    expect(wireResults.some(result => result.outcome === 'result'), 'the withdrawal result observer has a positive Native result').toBe(true)
  } finally {
    globalThis.fetch = originalFetch
    if (previousEnv.HOME === undefined) delete process.env.HOME
    else process.env.HOME = previousEnv.HOME
    if (previousEnv.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousEnv.DSH_HOME
    if (previousEnv.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = previousEnv.SPLIT_PROCESS_DSH_ANCHOR
    await scene.dispose()
  }
})

async function waitForTuiText(client: { text(): Promise<string> }, text: string, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if ((await client.text()).includes(text)) return
    if (Date.now() >= deadline) throw new Error(`${label}: TUI did not render ${JSON.stringify(text)}`)
    await sleep(25)
  }
}

async function waitForTuiTextGone(client: { text(): Promise<string> }, text: string, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!(await client.text()).includes(text)) return
    if (Date.now() >= deadline) throw new Error(`${label}: TUI did not clear ${JSON.stringify(text)}`)
    await sleep(25)
  }
}

async function openTuiSession(scene: SplitProcessScene, tui: SplitProcessClient, label: string): Promise<string> {
  const before = new Set(await scene.sessionIds())
  await tui.submit('/new')
  const status = await tui.waitForSurfaceStatus(
    record => record.sessionOpen === true && record.transport === 'connected'
      && record.surfaceMounted === true && typeof record.openSessionId === 'string'
      && !before.has(record.openSessionId),
    `${label}: empty Session committed`,
  )
  const sessionId = String(status.openSessionId)
  await scene.waitForHostSessionHeader(sessionId, `${label}: Session header`)
  return sessionId
}

async function submitTuiPrompt(
  scene: SplitProcessScene,
  tui: SplitProcessClient,
  sessionId: string,
  prompt: string,
  label: string,
): Promise<number> {
  const cut = durableEvents(scene, sessionId).length
  await tui.type(prompt)
  await waitForTuiText(tui, prompt.slice(0, 8), `${label}: composer prefix`)
  await tui.press('Enter')
  await scene.waitForSessionEvent(sessionId, cut,
    event => event.type === 'user/message' && Array.isArray(event.data?.content)
      && event.data.content.some((part: Record<string, any>) => part?.text === prompt),
    `${label}: authored user message`)
  return cut
}

async function exitTuiForTest(tui: SplitProcessClient, label: string): Promise<void> {
  await tui.press('Ctrl+U')
  await tui.press('Escape')
  await sleep(25)
  try {
    await tui.exitGracefully()
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('unproven composer')) throw error
    // A question/review seat can still be dismissing after the Host terminal
    // fact. Terminate this test-only TUI peer by its declared SIGTERM, then let
    // the Supervisor-verified close record the terminal instead of leaving the
    // Scene with an unclosed process Client.
    await tui.signal('SIGTERM')
    await tui.waitForExit(30_000)
    await tui.close()
    return
  }
  const exit = await tui.close()
  expect(exit.code, `${label}: native exit code`).toBe(0)
  expect(exit.signal, `${label}: native exit signal`).toBeNull()
}

test('preserves pending interactions across native root startup and replacement', { timeout: 900_000 }, async () => {
  const scene = await createSplitProcessScene()
  const previousEnv = { HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME, SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR }
  const originalFetch = globalThis.fetch
  let mux: NativeMuxControl | undefined
  let tui: SplitProcessClient | undefined
  let firstClient: NativeClient | undefined
  let firstHandle: NativeSession | undefined
  let releaseList: (() => void) | undefined
  let firstAttach: Promise<NativeClient> | undefined
  try {
    process.env.HOME = scene.installation.base.env.HOME
    process.env.DSH_HOME = scene.installation.dshHome
    process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
    const nativeEntry = await loadNativeEntryForTest(scene)
    const host = await scene.startHost({ scenario: 'question', officialKeyedQuestion: true })
    const origin = defined(host.ready.localHost.origin, 'startup Host origin')
    const tuiLabel = 'g2-pending-startup'
    tui = await scene.startClient({ label: tuiLabel, ...clientDirectories(scene, tuiLabel) })
    const firstSessionId = await openTuiSession(scene, tui, 'g2 startup peer')
    await submitTuiPrompt(scene, tui, firstSessionId,
      'interaction startup acp-question-blocking', 'g2 startup peer prompt')
    const firstQuestion = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'question-request' && event.sessionId === firstSessionId,
      'g2 startup Host question-request')
    const firstCallId = String(firstQuestion.callId)
    await waitForTuiText(tui, '[1] Proceed', 'g2 startup Question painted')

    // Real session/list response barrier: the real successful list body is
    // obtained from the Host and held before the Native attach may complete.
    let holdNextList = true
    let listArrived = false
    let listReleased = false
    let listResponse: Record<string, any> | undefined
    const wireResults: Array<Record<string, any>> = []
    const listGate = new Promise<void>(resolve => {
      releaseList = () => { listReleased = true; resolve() }
    })
    globalThis.fetch = async (input, init) => {
      const method = methodOf(init)
      if (method === '$events/result' && typeof init?.body === 'string') {
        try {
          const body = JSON.parse(init.body) as Record<string, any>
          const args = body?.payload?.args ?? body?.payload ?? {}
          wireResults.push({ eventId: args.eventId, clientId: args.clientId, outcome: args.outcome?.kind })
        } catch { /* the real carrier still receives the bytes */ }
      }
      if (method === 'session/list' && holdNextList && !listArrived) {
        holdNextList = false
        const response = await originalFetch(input, init)
        listResponse = {
          status: response.status,
          ok: response.ok,
          contentType: response.headers.get('content-type'),
          bodyBytes: (await response.clone().text()).length,
        }
        listArrived = true
        if (!listReleased) await Promise.race([listGate, abortPromise(init?.signal)])
        return response
      }
      return await originalFetch(input, init)
    }
    mux = await installNativeMuxControl(nativeEntry, origin, { observeEndpoints: ['$events'] })
    const questionCallbacks: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
    const callbackGates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>>> = []
    let firstAttachSettled = false
    firstAttach = attach(scene, host, { onQuestion: async request => {
      questionCallbacks.push(request)
      const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
      callbackGates.push(gate)
      return await withAbort(gate.promise, request.signal)
    } })
    firstAttach.then(() => { firstAttachSettled = true }, () => { firstAttachSettled = true })
    await waitFor('startup real session/list response held', () => listArrived, value => value === true)
    const pendingFrame = defined(await waitFor('startup pending $events waterfall', () => mux!.rows().find(row =>
      JSON.stringify(row.value).includes(firstCallId)), value => value !== undefined), 'startup pending frame')
    expect(listResponse?.ok, 'the held session/list response is a real success').toBe(true)
    expect(firstAttachSettled, 'the real session/list response barrier must hold attach completion').toBe(false)
    releaseList?.()
    firstClient = await settleWithin(firstAttach, 'startup attach settlement', 60_000)
    firstHandle = ok(await firstClient.openSession(firstSessionId), 'startup exact Session handle')
    const firstCallback = defined(await waitFor('startup Native callback', () => questionCallbacks.find(callback =>
      callback.callId === firstCallId), value => value !== undefined), 'startup Native callback')
    expect(firstCallback.callId).toBe(firstCallId)
    const firstGate = defined(callbackGates.find((_gate, index) => questionCallbacks[index]?.callId === firstCallId), 'startup callback gate')
    firstGate.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'question-settled' && event.sessionId === firstSessionId,
      'startup Host settlement')
    const startupWire = wireResults.find(result => result.outcome === 'result')
    expect(startupWire?.eventId, 'the startup Native result belongs to the held waterfall event').toBe(pendingFrame.value.eventId)
    const readyFrame = defined(await waitFor('startup $events ready frame', () => mux!.rows().find(row =>
      row.value?.type === 'ready'), value => value !== undefined), 'startup $events ready frame')
    expect(startupWire?.clientId, 'the startup Native result belongs to the ready client').toBe(readyFrame.value.clientId)
    await waitFor('startup pending zero', () => ok(firstClient!.status(), 'startup status').pendingInteractions, pending => pending === 0)
    await waitForTuiTextGone(tui, '[1] Proceed', 'startup peer question modal closed')
    await exitTuiForTest(tui, 'g2 startup peer')
    tui = undefined
    await firstHandle.close()
    firstHandle = undefined
    await firstClient.close()
    firstClient = undefined

    // Pending startup interruption: a real pending waterfall exists while the
    // held session/list response blocks attach. Terminate the exact old control
    // carrier; attach fails; an unclaimed fresh attach delegates the original
    // request to the existing independent TUI peer.
    {
      const interruptionLabel = 'g2-pending-startup-interruption'
      tui = await scene.startClient({ label: interruptionLabel, ...clientDirectories(scene, interruptionLabel) })
      const interruptionSessionId = await openTuiSession(scene, tui, 'g2 startup-interruption')
      await submitTuiPrompt(scene, tui, interruptionSessionId,
        'interaction startup-interruption acp-question-blocking', 'g2 startup-interruption prompt')
      const interruptionQuestion = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
        event => event.kind === 'question-request' && event.sessionId === interruptionSessionId,
        'g2 startup-interruption Host question-request')
      const interruptionCallId = String(interruptionQuestion.callId)
      await waitForTuiText(tui, '[1] Proceed', 'g2 startup-interruption Question painted')
      const currentFetch = globalThis.fetch
      const wireBeforeInterruption = wireResults.length
      let interruptionListArrived = false
      let interruptionListOk = false
      let releaseInterruptionList: (() => void) | undefined
      const interruptionGate = new Promise<void>(resolve => { releaseInterruptionList = () => resolve() })
      globalThis.fetch = async (input, init) => {
        if (methodOf(init) === 'session/list') {
          const response = await currentFetch(input, init)
          interruptionListOk = response.ok
          interruptionListArrived = true
          await interruptionGate
          return response
        }
        return await currentFetch(input, init)
      }
      const interruptionAbort = new AbortController()
      const interruptionCallbacks: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
      let interruptionAttachSettled = false
      let pendingAttach: Promise<{ readonly kind: 'ok'; readonly value: NativeClient }
        | { readonly kind: 'error'; readonly error: unknown }> | undefined
      let fresh: NativeClient | undefined
      let freshHandle: NativeSession | undefined
      try {
        const beforeSockets = new Set(mux!.opens().map(open => open.socket))
        pendingAttach = attach(scene, host, {
          signal: interruptionAbort.signal,
          onQuestion: async request => {
            interruptionCallbacks.push(request)
            throw new Error('the interrupted old root must not invoke a callback')
          },
        }).then(
          value => ({ kind: 'ok' as const, value }),
          error => ({ kind: 'error' as const, error }),
        )
        pendingAttach.finally(() => { interruptionAttachSettled = true }).catch(() => undefined)
        await waitFor('interruption real session/list response held', () => interruptionListArrived, value => value === true, 20_000)
        const oldControl = defined(await waitFor('interruption old control stream', () => mux!.opens().find(open =>
          open.endpoint === '$events' && !beforeSockets.has(open.socket)), value => value !== undefined),
        'interruption old control stream')
        const oldReady = defined(await waitFor('interruption old $events ready', () => mux!.rows().find(row =>
          row.socket === oldControl.socket && row.value?.type === 'ready'), value => value !== undefined),
        'interruption old $events ready')
        const oldWaterfall = defined(await waitFor('interruption old $events pending waterfall', () => mux!.rows().find(row =>
          row.socket === oldControl.socket && row.value?.type === 'waterfall'
          && row.value.event === 'user-questions/request' && row.value.request?.wait?.callId === interruptionCallId),
        value => value !== undefined), 'interruption old $events pending waterfall')
        expect(interruptionListOk, 'the held session/list response is a real success').toBe(true)
        expect(interruptionAttachSettled, 'the old attach must still be incomplete at the pending waterfall').toBe(false)
        expect(interruptionCallbacks, 'the interrupted old root has no eligible handle/callback').toHaveLength(0)
        expect(oldWaterfall.value.agentId, 'the old pending waterfall belongs to the exact Session').toBe(interruptionSessionId)
        expect(oldReady.value.clientId, 'the old pending waterfall has a real ready client').toBeTypeOf('string')
        mux!.terminate(oldControl.socket)
        interruptionAbort.abort(new Error('startup interruption'))
        releaseInterruptionList?.()
        const outcome = await settleWithin(defined(pendingAttach, 'interruption pending attach'),
          'interruption attach failure', 30_000)
        expect(outcome.kind, 'the interrupted startup attach must fail').toBe('error')
        expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(event =>
          event.kind === 'question-settled' && event.sessionId === interruptionSessionId),
        'the interrupted old attach must not settle the Host').toBe(false)
        expect(wireResults.slice(wireBeforeInterruption).some(result =>
          result.outcome === 'result' || result.outcome === 'rejected'),
        'the interrupted old attach must not emit a fake result').toBe(false)
        expect(wireResults.slice(wireBeforeInterruption).some(result =>
          result.eventId === oldWaterfall.value.eventId), 'the interrupted old event emitted no wire result').toBe(false)
        expect(interruptionCallbacks, 'the interrupted old invocation never entered a live callback').toHaveLength(0)

        // Fresh attach deliberately has no callback: the official next() owner
        // must delegate to the existing independent TUI peer.
        const beforeFreshSockets = new Set(mux!.opens().map(open => open.socket))
        fresh = await attach(scene, host)
        const freshControl = defined(await waitFor('interruption fresh control stream', () => mux!.opens().find(open =>
          open.endpoint === '$events' && !beforeFreshSockets.has(open.socket)), value => value !== undefined),
        'interruption fresh control stream')
        const freshReady = defined(await waitFor('interruption fresh $events ready', () => mux!.rows().find(row =>
          row.socket === freshControl.socket && row.value?.type === 'ready'), value => value !== undefined),
        'interruption fresh $events ready')
        const freshWaterfall = defined(await waitFor('interruption fresh $events pending waterfall', () => mux!.rows().find(row =>
          row.socket === freshControl.socket && row.value?.type === 'waterfall'
          && row.value.event === 'user-questions/request' && row.value.request?.wait?.callId === interruptionCallId),
        value => value !== undefined), 'interruption fresh $events pending waterfall')
        expect(freshWaterfall.value.agentId, 'the fresh pending waterfall belongs to the exact Session').toBe(interruptionSessionId)
        expect(freshReady.value.clientId, 'the fresh pending waterfall has a real ready client').toBeTypeOf('string')
        freshHandle = ok(await fresh.openSession(interruptionSessionId), 'interruption fresh exact Session handle')
        const freshNext = defined(await waitFor('interruption fresh exact next wire', () => wireResults.find(result =>
          result.clientId === freshReady.value.clientId
          && result.eventId === freshWaterfall.value.eventId
          && result.outcome === 'next'), value => value !== undefined), 'interruption fresh exact next wire')
        expect(freshNext.outcome, 'the unclaimed fresh delivery must return official next').toBe('next')
        await tui.type('1')
        await waitForTuiText(tui, 'Review your answer before submit', 'interruption answer review')
        await tui.press('Enter')
        const settled = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-settled' && event.sessionId === interruptionSessionId,
          'interruption TUI Host settlement')
        expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
        expect(ok(await fresh.status(), 'interruption fresh status').pendingInteractions).toBe(0)
        await waitForTuiTextGone(tui, '[1] Proceed', 'interruption question modal closed')
        await exitTuiForTest(tui, 'g2 startup-interruption peer')
        tui = undefined
      } finally {
        releaseInterruptionList?.()
        globalThis.fetch = currentFetch
        try {
          interruptionAbort.abort(new Error('startup interruption cleanup'))
          if (pendingAttach !== undefined) {
            const settled = await settleWithin(pendingAttach, 'interruption pending attach cleanup', 30_000)
            if (settled.kind === 'ok') await settled.value.close()
          }
        } finally {
          await freshHandle?.close()
          await fresh?.close()
        }
      }
    }

    // A new pending Question is created while the previous Native root is
    // gone. A fresh root must answer the same original invocation; no handle
    // from the old root may survive.
    const replacementLabel = 'g2-pending-replacement'
    tui = await scene.startClient({ label: replacementLabel, ...clientDirectories(scene, replacementLabel) })
    const secondSessionId = await openTuiSession(scene, tui, 'g2 replacement peer')
    await submitTuiPrompt(scene, tui, secondSessionId,
      'interaction replacement acp-question-blocking', 'g2 replacement peer prompt')
    const secondQuestion = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'question-request' && event.sessionId === secondSessionId,
      'g2 replacement Host question-request')
    const secondCallId = String(secondQuestion.callId)
    await waitForTuiText(tui, '[1] Proceed', 'g2 replacement Question painted')
    // The old root receives this SAME pending Host invocation but no handle is
    // opened. Closing that root must not settle/reject the Host; the fresh root
    // must later receive the same callId on the exact Session handle.
    const oldRootCallbacks: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
    const oldRoot = await attach(scene, host, { onQuestion: async request => {
      oldRootCallbacks.push(request)
      throw new Error('the old root has no eligible handle and must not invoke this callback')
    } })
    try {
      await waitFor('old root pending Question', () => ok(oldRoot.status(), 'old root pending status').pendingInteractions,
        pending => pending === 1, 30_000)
      expect(oldRootCallbacks, 'no handle means no callback on the old root').toHaveLength(0)
      expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(event =>
        event.kind === 'question-settled' && event.sessionId === secondSessionId), 'the old root close must not settle the Host').toBe(false)
      await oldRoot.close()
    } finally {
      await oldRoot.close().catch(() => undefined)
    }
    expect(wireResults.filter(result => result.outcome === 'rejected'), 'the old root must not reject the same pending invocation').toHaveLength(0)
    expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(event =>
      event.kind === 'question-settled' && event.sessionId === secondSessionId), 'the old root close must leave the Host pending').toBe(false)

    const secondCallbacks: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
    const secondGates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>>> = []
    const secondClient = await attach(scene, host, { onQuestion: async request => {
      secondCallbacks.push(request)
      const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
      secondGates.push(gate)
      return await withAbort(gate.promise, request.signal)
    } })
    let secondHandle: NativeSession | undefined
    try {
      secondHandle = ok(await secondClient.openSession(secondSessionId), 'replacement exact Session handle')
      const secondCallback = defined(await waitFor('replacement Native callback', () => secondCallbacks.find(callback =>
        callback.callId === secondCallId), value => value !== undefined), 'replacement Native callback')
      expect(secondCallback.callId).toBe(secondCallId)
      const secondGate = defined(secondGates.find((_gate, index) => secondCallbacks[index]?.callId === secondCallId), 'replacement callback gate')
      secondGate.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
      const settled = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
        event => event.kind === 'question-settled' && event.sessionId === secondSessionId,
        'replacement Host settlement')
      expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
      const hostAfter = await scene.hostStatus(host)
      expect(hostAfter.localHost.instanceId).toBe(host.ready.localHost.instanceId)
      expect(hostAfter.localHost.hostPid).toBe(host.ready.localHost.hostPid)
      await waitFor('replacement pending zero', () => ok(secondClient.status(), 'replacement status').pendingInteractions, pending => pending === 0)
      await waitForTuiTextGone(tui, '[1] Proceed', 'replacement peer question modal closed')
      await exitTuiForTest(tui, 'g2 replacement peer')
      tui = undefined
      writeFileSync(join(evidenceDir, 'g2-startup-replacement.json'), JSON.stringify({
        candidate: scene.candidate,
        first: { sessionId: firstSessionId, callId: firstCallId, listResponse, pendingFrame },
        second: { sessionId: secondSessionId, callId: secondCallId, settled },
        hostAfter: { instanceId: hostAfter.localHost.instanceId, hostPid: hostAfter.localHost.hostPid },
      }, null, 2), { mode: 0o600 })
    } finally {
      await secondHandle?.close()
      await secondClient.close()
    }
    // Real peer winner: the TUI answers the same pending invocation while the
    // Native callback is held. The Native callback signal aborts, no Native
    // result is written, and only the peer's Host settlement wins.
    {
      const peerLabel = 'g2-pending-peer-winner'
      tui = await scene.startClient({ label: peerLabel, ...clientDirectories(scene, peerLabel) })
      const thirdSessionId = await openTuiSession(scene, tui, 'g2 peer-winner')
      await submitTuiPrompt(scene, tui, thirdSessionId,
        'interaction peer-winner acp-question-blocking', 'g2 peer-winner prompt')
      const thirdQuestion = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
        event => event.kind === 'question-request' && event.sessionId === thirdSessionId,
        'g2 peer-winner Host question-request')
      const thirdCallId = String(thirdQuestion.callId)
      await waitForTuiText(tui, '[1] Proceed', 'g2 peer-winner Question painted')
      const thirdCallbacks: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
      const thirdGates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>>> = []
      const thirdClient = await attach(scene, host, { onQuestion: async request => {
        thirdCallbacks.push(request)
        const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
        thirdGates.push(gate)
        return await withAbort(gate.promise, request.signal)
      } })
      let thirdHandle: NativeSession | undefined
      try {
        thirdHandle = ok(await thirdClient.openSession(thirdSessionId), 'peer-winner exact Session handle')
        const thirdCallback = defined(await waitFor('peer-winner Native callback', () => thirdCallbacks.find(callback =>
          callback.callId === thirdCallId), value => value !== undefined), 'peer-winner Native callback')
        expect(thirdCallbacks).toHaveLength(1)
        await thirdHandle.close()
        thirdHandle = undefined
        await waitFor('peer-winner no-successor pending one', () => ok(thirdClient.status(), 'peer-winner no-successor status').pendingInteractions,
          pending => pending === 1)
        await tui.type('1')
        await waitForTuiText(tui, 'Review your answer before submit', 'peer-winner answer review')
        await tui.press('Enter')
        const settled = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-settled' && event.sessionId === thirdSessionId,
          'peer-winner Host settlement')
        expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
        await waitFor('peer-winner callback aborted', () => thirdCallback.signal?.aborted, aborted => aborted === true, 30_000)
        expect(thirdGates, 'the Native callback was never answered locally').toHaveLength(1)
        expect(wireResults.filter(result => result.outcome === 'rejected'), 'the peer winner produced no Native rejected result').toHaveLength(0)
        await waitFor('peer-winner pending zero', () => ok(thirdClient.status(), 'peer-winner status').pendingInteractions, pending => pending === 0)
        await waitForTuiTextGone(tui, 'Review your answer before submit', 'peer-winner review modal closed')
        await waitForTuiTextGone(tui, '[1] Proceed', 'peer-winner question modal closed')
        await exitTuiForTest(tui, 'g2 peer-winner peer')
        tui = undefined
      } finally {
        await thirdHandle?.close()
        await thirdClient.close()
      }
    }

    // Active noncooperative callback: the callback ignores its local signal,
    // calls status() and starts the same-root close from inside the callback.
    // The real root close must still abort the local attempt, leave the Host
    // pending, and allow an independent fresh root to answer the SAME callId.
    {
      const activeLabel = 'g2-pending-active-close'
      tui = await scene.startClient({ label: activeLabel, ...clientDirectories(scene, activeLabel) })
      const activeSessionId = await openTuiSession(scene, tui, 'g2 active-close')
      await submitTuiPrompt(scene, tui, activeSessionId,
        'interaction active-close acp-question-blocking', 'g2 active-close prompt')
      const activeQuestion = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
        event => event.kind === 'question-request' && event.sessionId === activeSessionId,
        'g2 active-close Host question-request')
      const activeCallId = String(activeQuestion.callId)
      await waitForTuiText(tui, '[1] Proceed', 'g2 active-close Question painted')
      let activeClient: NativeClient | undefined
      const activeRequests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
      const activePending: number[] = []
      const activeGate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
      let activeClose: Promise<unknown> | undefined
      activeClient = await attach(scene, host, { onQuestion: async request => {
        activeRequests.push(request)
        activePending.push(ok(await activeClient!.status(), 'active-close status').pendingInteractions)
        activeClose ??= activeClient!.close()
        // Deliberately noncooperative: ignore request.signal; a late answer is
        // supplied after the fresh root has settled the same invocation.
        return await activeGate.promise
      } })
      let activeHandle: NativeSession | undefined
      try {
        activeHandle = ok(await activeClient.openSession(activeSessionId), 'active-close exact Session handle')
        const activeCallback = defined(await waitFor('active-close native callback', () => activeRequests[0],
          value => value !== undefined), 'active-close native callback')
        expect(activeCallback.callId).toBe(activeCallId)
        expect(activePending[0]).toBe(1)
        await waitFor('active-close callback signal aborted', () => activeCallback.signal?.aborted, aborted => aborted === true, 30_000)
        await activeClose
        expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(event =>
          event.kind === 'question-settled' && event.sessionId === activeSessionId), 'the active root close must leave the Host pending').toBe(false)
        expect(wireResults.filter(result => result.outcome === 'rejected'), 'the active root close produced no Native rejected result').toHaveLength(0)

        const freshRequests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
        const freshGates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>>> = []
        const fresh = await attach(scene, host, { onQuestion: async request => {
          freshRequests.push(request)
          const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
          freshGates.push(gate)
          return await withAbort(gate.promise, request.signal)
        } })
        let freshHandle: NativeSession | undefined
        try {
          freshHandle = ok(await fresh.openSession(activeSessionId), 'active-close fresh exact Session handle')
          const freshCallback = defined(await waitFor('active-close fresh-root callback', () => freshRequests[0],
            value => value !== undefined), 'active-close fresh-root callback')
          expect(freshCallback.callId).toBe(activeCallId)
          expect(freshGates[0]).toBeDefined()
          freshGates[0]!.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
          const settled = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
            event => event.kind === 'question-settled' && event.sessionId === activeSessionId,
            'active-close fresh-root Host settlement')
          expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
          await waitFor('active-close pending zero', () => ok(fresh.status(), 'active-close fresh status').pendingInteractions,
            pending => pending === 0)
          activeGate.reject(new Error('active-close late rejection'))
          await activeGate.promise.catch(() => undefined)
          expect(wireResults.filter(result => result.outcome === 'rejected'), 'the active late rejection produced no Native rejected result').toHaveLength(0)
          await waitForTuiTextGone(tui, '[1] Proceed', 'active-close question modal closed')
          await exitTuiForTest(tui, 'g2 active-close peer')
          tui = undefined
        } finally {
          await freshHandle?.close()
          await fresh.close()
        }
      } finally {
        await activeHandle?.close().catch(() => undefined)
        await activeClient?.close().catch(() => undefined)
      }
    }

    // Real live carrier termination: a held Native callback loses its exact
    // transport. The old root expires; the Host remains pending; an independent
    // fresh root answers the SAME callId on the same Session.
    {
      const carrierLabel = 'g2-pending-carrier-loss'
      tui = await scene.startClient({ label: carrierLabel, ...clientDirectories(scene, carrierLabel) })
      const carrierSessionId = await openTuiSession(scene, tui, 'g2 carrier-loss')
      await submitTuiPrompt(scene, tui, carrierSessionId,
        'interaction carrier-loss acp-question-blocking', 'g2 carrier-loss prompt')
      const carrierQuestion = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
        event => event.kind === 'question-request' && event.sessionId === carrierSessionId,
        'g2 carrier-loss Host question-request')
      const carrierCallId = String(carrierQuestion.callId)
      await waitForTuiText(tui, '[1] Proceed', 'g2 carrier-loss Question painted')
      let carrierClient: NativeClient | undefined
      const carrierRequests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
      const carrierGates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>>> = []
      carrierClient = await attach(scene, host, { onQuestion: async request => {
        carrierRequests.push(request)
        const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
        carrierGates.push(gate)
        return await gate.promise
      } })
      let carrierHandle: NativeSession | undefined
      try {
        const beforeCarrier = ok(await carrierClient.status(), 'carrier status before termination')
        carrierHandle = ok(await carrierClient.openSession(carrierSessionId), 'carrier-loss exact Session handle')
        const carrierCallback = defined(await waitFor('carrier-loss Native callback', () => carrierRequests[0],
          value => value !== undefined), 'carrier-loss Native callback')
        const follow = defined(await waitFor('carrier-loss $events follow', () => mux!.opens().filter(open =>
          open.endpoint === '$events').at(-1), value => value !== undefined), 'carrier-loss $events follow')
        mux!.terminate(follow.socket)
        await waitFor('carrier-loss callback aborted', () => carrierCallback.signal?.aborted, aborted => aborted === true, 30_000)
        expect(carrierHandle.snapshot().kind, 'the terminated carrier expires the old handle').not.toBe('ok')
        const replacement = defined(await waitFor('carrier-loss connected replacement generation', async () => {
          const status = await carrierClient!.status()
          return status.kind === 'ok' && status.value.transport === 'connected'
            && status.value.generationId !== beforeCarrier.generationId ? status.value : undefined
        }, value => value !== undefined, 30_000), 'carrier-loss connected replacement generation')
        expect(replacement.pendingInteractions, 'the replacement generation keeps the pending invocation').toBe(1)
        expect(carrierRequests, 'the old root must not re-offer the pending callback on the replacement generation').toHaveLength(1)
        expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(event =>
          event.kind === 'question-settled' && event.sessionId === carrierSessionId), 'the carrier loss must leave the Host pending').toBe(false)
        expect(wireResults.filter(result => result.outcome === 'rejected'), 'the carrier loss produced no Native rejected result').toHaveLength(0)
        await carrierClient.close()
        carrierClient = undefined

        const freshRequests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
        const freshGates: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>>> = []
        const fresh = await attach(scene, host, { onQuestion: async request => {
          freshRequests.push(request)
          const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
          freshGates.push(gate)
          return await withAbort(gate.promise, request.signal)
        } })
        let freshHandle: NativeSession | undefined
        try {
          freshHandle = ok(await fresh.openSession(carrierSessionId), 'carrier-loss fresh exact Session handle')
          const freshCallback = defined(await waitFor('carrier-loss fresh callback', () => freshRequests[0],
            value => value !== undefined), 'carrier-loss fresh callback')
          expect(freshCallback.callId).toBe(carrierCallId)
          freshGates[0]!.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
          await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
            event => event.kind === 'question-settled' && event.sessionId === carrierSessionId,
            'carrier-loss fresh Host settlement')
          await waitFor('carrier-loss pending zero', () => ok(fresh.status(), 'carrier-loss fresh status').pendingInteractions,
            pending => pending === 0)
          await waitForTuiTextGone(tui, '[1] Proceed', 'carrier-loss question modal closed')
          await exitTuiForTest(tui, 'g2 carrier-loss peer')
          tui = undefined
        } finally {
          await freshHandle?.close()
          await fresh.close()
        }
      } finally {
        await carrierHandle?.close().catch(() => undefined)
        await carrierClient?.close().catch(() => undefined)
      }
    }

    await scene.stopHost(host)
  } finally {
    const cleanupErrors: Error[] = []
    releaseList?.()
    try {
      if (firstClient === undefined && firstAttach !== undefined) {
        const recovered = await settleWithin(firstAttach, 'cleanup startup attach settlement', 60_000)
        await recovered.close()
      }
    } catch (error) {
      cleanupErrors.push(asError(error))
    } finally {
      globalThis.fetch = originalFetch
      try {
        await firstHandle?.close()
      } catch (error) {
        cleanupErrors.push(asError(error))
      }
      try {
        await firstClient?.close()
      } catch (error) {
        cleanupErrors.push(asError(error))
      }
      try {
        mux?.dispose()
      } catch (error) {
        cleanupErrors.push(asError(error))
      }
      if (tui !== undefined) {
        try {
          await exitTuiForTest(tui, 'g2 pending cleanup peer')
        } catch (error) {
          cleanupErrors.push(asError(error))
        }
      }
      if (previousEnv.HOME === undefined) delete process.env.HOME
      else process.env.HOME = previousEnv.HOME
      if (previousEnv.DSH_HOME === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousEnv.DSH_HOME
      if (previousEnv.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
      else process.env.SPLIT_PROCESS_DSH_ANCHOR = previousEnv.SPLIT_PROCESS_DSH_ANCHOR
      try {
        await scene.dispose()
      } catch (error) {
        cleanupErrors.push(asError(error))
      }
    }
    if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, 'split-process startup cleanup failed')
  }
})
