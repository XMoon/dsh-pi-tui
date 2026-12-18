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
import compatMatrix from '../../../../src/dsh-compat-matrix.json' with { type: 'json' }

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  type SessionEvent,
} from '../../../support/split-process-fixture.ts'
import { submitFirstPrompt } from '../../../support/split-process-skills-ui.ts'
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
  let primary: unknown
  try {
    process.env.HOME = scene.installation.base.env.HOME
    process.env.DSH_HOME = scene.installation.dshHome
    process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
    const nativeEntry = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'native-client.mjs')
    expect(existsSync(nativeEntry), `installed Native entry is absent: ${nativeEntry}`).toBe(true)
    ;({ attachNativeClient } = await import(pathToFileURL(nativeEntry).href) as {
      attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
    });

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
      writeFileSync(join(fakeAnchorDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }), { mode: 0o600 })
      await expect(attachNativeClient({ ...base, dshAnchor: join(fakeAnchorDir, 'package.json') }))
        .rejects.toMatchObject({ code: 'NATIVE_CLIENT_UNSUPPORTED_DSH' })
    }

    // One real Host carries the stale-registry, authentication, realm,
    // explicit close, same-realm reattach and generation rollover lifecycle;
    // it creates no Session.
    const host = await scene.startHost({ scenario: 'foreground-tool', holdTool: true })
    try {
    // A standalone consumer has no DSH launcher argv or private Split anchor.
    // Reuse this real Host; the subsequent parent attach also proves it survived.
    const externalEnv = { ...process.env }
    delete externalEnv.SPLIT_PROCESS_DSH_ANCHOR
    const external = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import assert from 'node:assert/strict'
      import { attachNativeClient } from ${JSON.stringify(pathToFileURL(nativeEntry).href)}
      const client = await attachNativeClient({
        dshAnchor: ${JSON.stringify(scene.installation.anchor)},
        profile: 'pi-tui',
        expectedScopeId: ${JSON.stringify(scene.scope.scopeId)},
        expectedInstanceId: ${JSON.stringify(host.ready.localHost.instanceId)},
      })
      try {
        const status = client.status()
        assert.equal(status.kind, 'ok')
        assert.equal(status.value.transport, 'connected')
        assert.equal(status.value.identity.hostPid, ${JSON.stringify(host.ready.localHost.hostPid)})
        assert.equal(status.value.identity.instanceId, ${JSON.stringify(host.ready.localHost.instanceId)})
        assert.equal((await client.listSessions()).kind, 'ok')
        assert.equal(process.env.SPLIT_PROCESS_DSH_ANCHOR, undefined)
      } finally {
        await client.close()
      }
    `], { cwd: scene.workDir, env: externalEnv, encoding: 'utf8', timeout: 60_000 })
    expect(external.error, external.stderr).toBeUndefined()
    expect({ code: external.status, signal: external.signal }, external.stderr).toEqual({ code: 0, signal: null })
    {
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
        expect(identity.dshVersion).toBe(compatMatrix.current.upgradeDsh)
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

        // Fence the actual mounted startup, not the earlier HTTP authentication
        // socket. Hold the real initial list response until the caller aborts.
        const startupAbort = new AbortController()
        const startupFetch = globalThis.fetch
        const heldStartupList = Promise.withResolvers<void>()
        let startupListArrived = false
        globalThis.fetch = async (input, init) => {
          const response = await startupFetch(input, init)
          if (methodOf(init) === 'session/list' && !startupListArrived) {
            startupListArrived = true
            await heldStartupList.promise
          }
          return response
        }
        const cancelledOutcome = attach(scene, host, { signal: startupAbort.signal }).then(
          value => ({ kind: 'ok' as const, value }),
          error => ({ kind: 'error' as const, error }),
        )
        try {
          await waitFor('startup initial list response', () => startupListArrived, value => value, 20_000)
          await waitFor('startup Socket acquired', () => hasEstablishedSocket(hostPort), acquired => acquired, 30_000)
          startupAbort.abort(new Error('startup-cancel'))
          heldStartupList.resolve()
          const outcome = await settleWithin(cancelledOutcome, 'startup cancellation settlement', 30_000)
          expect(outcome.kind).toBe('error')
          if (outcome.kind === 'error') {
            expect((outcome.error as { code?: string }).code).not.toBe('NATIVE_CLIENT_REALM_BUSY')
            expect(outcome.error).toBeInstanceOf(Error)
            expect((outcome.error as Error).message).toBe('remote client runtime: aborted before initial readiness')
            expect((outcome.error as Error).cause).toBe(startupAbort.signal.reason)
          }
          await waitFor('startup Socket released', () => !hasEstablishedSocket(hostPort), released => released, 30_000)
        } finally {
          globalThis.fetch = startupFetch
          startupAbort.abort(new Error('startup-cancel'))
          heldStartupList.resolve()
          const outcome = await settleWithin(cancelledOutcome, 'startup cancellation cleanup', 30_000)
          if (outcome.kind === 'ok') await outcome.value.close()
        }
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
      } finally {
        try {
          await first?.close()
        } finally {
          await fresh?.close()
        }
      }
    }

    // A Connection rollover before attach publication must fail closed, then permit a fresh root.
    {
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
        defined(await waitFor('startup rollover replacement control stream', () => mux?.opens().find(open =>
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
          mux?.releaseHeld()
          mux?.dispose()
        }
      }
    }
    } finally {
      await scene.stopHost(host)
    }

  } catch (error) {
    primary = error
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
  }
})

test('qualifies installed Native Client prompt ACK-loss recovery and image attachment readback', { timeout: 900_000 }, async () => {
  const scene = await createSplitProcessScene()
  const previousEnv = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR,
    SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK: process.env.SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK,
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
    });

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
            NAF_ACK_NATIVE_ENTRY: pathToFileURL(nativeEntry).href,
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
        await waitForPromptTerminal(scene, sessionId, requestId, 'ACK-loss prompt')
        const matching = durableEvents(scene, sessionId).filter(event =>
          event.type === 'user/message' && event.data?.source?.rpcId === requestId)
        expect(matching).toHaveLength(1)
        expect(durableEvents(scene, sessionId).filter(event => event.type === 'turn/end')).toHaveLength(1)
      } finally {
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

        await waitForPromptTerminal(scene, sessionId, prompt.requestId, 'image prompt')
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
  } catch (error) {
    primary = error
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
    defined(await waitFor('child continuation assistant inside its Turn', () =>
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
    await waitForPromptTerminal(scene, sessionId, parentPrompt.requestId, 'parent prompt that started the child')
    expect(ordinaryCancelCalls().length, 'the parent Turn must never be cancelled').toBe(ordinaryCancelsBefore)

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
    } finally {
      await freshClient.close()
    }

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
      } finally {
        await coldChild.close()
      }
    } finally {
      await coldClient.close()
    }
  } catch (error) {
    primary = error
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
      throw cleanupErrors[0]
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

    await session.close()
  } catch (error) {
    primary = error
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
      throw cleanupErrors[0]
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

test('scoped S and M preserve exact Agent ownership, cross-ingress conflicts and retirement', { timeout: PR4_TIMEOUT_MS }, async () => {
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
    await promptAndSettle(scene, a.sessionId, sibling, `B1_PLAIN_A ${reNonce}`, 'A: sibling prompt with the successor S')
    const reFacts = await waitB1ModelRecord(host, a.sessionId, 'B1_PLAIN_A', reNonce, 'A: sibling model facts')
    expect(reFacts.nativeSystemPrompt?.markers, 'the retired append is gone and only the successor is present').toEqual({ a: 0, b: 1 })
    await reacquired.close()
    await waitForPromptMarkerAbsent(host, a.sessionId, 'hasB')

    // Reuse the live Agents and both ingresses after the exact S retirement.
    // The next ACP acquisition must succeed on the same Agent.
    {
      const acpS = await peer.request('session/resume', {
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
      expect((await peer.request('session/close', { sessionId: a.sessionId })).error, 'ACP S close settles').toBeUndefined()
      const echoAfterSClose = `pr4c2c-${randomUUID().slice(0, 8)}`
      await promptAndSettle(scene, a.sessionId, mHandle, `B1_ECHO_A ${echoAfterSClose}`, 'A: M after S close')
      const afterSClose = await waitB1ModelRecord(host, a.sessionId, 'B1_ECHO_A', echoAfterSClose, 'A: M still live')
      expect(afterSClose.hasEchoTool, 'the Native M hold survives the ACP S close').toBe(true)
      expect(afterSClose.nativeSystemPrompt?.markers?.b, 'the closed ACP S is absent from the next turn').toBe(0)

      // A same-kind M from the ACP ingress must be refused while Native owns M.
      const conflict = await peer.request('session/resume', {
        sessionId: a.sessionId,
        cwd: a.cwd,
        mcpServers: [b1ServerDeclaration(host, 'b1other', `pr4c2d-${randomUUID().slice(0, 8)}`,
          join(host.workloadRoot!, 'b1-conflict-server.jsonl'))],
      })
      expect(conflict.result, 'the second M reservation must not attach').toBeUndefined()
      expect(conflict.error?.data?.code, 'the same-kind conflict uses the stable ACP busy family').toBe('LOCAL_ACP_MCP_AGENT_BUSY')
      const recovered = await peer.request('session/resume', { sessionId: a.sessionId, cwd: a.cwd })
      expect(recovered.error, 'a plain ACP resume recovers after the M refusal').toBeUndefined()
      await peer.request('session/close', { sessionId: a.sessionId })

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
      const acpM = await peer.request('session/resume', {
        sessionId: a.sessionId,
        cwd: a.cwd,
        mcpServers: [b1ServerDeclaration(host, 'b1scope', acpNonce, acpProof)],
      })
      expect(acpM.error, 'the ACP M successor attaches after the confirmed terminal').toBeUndefined()
      const acpPromptNonce = `pr4c2f-${randomUUID().slice(0, 8)}`
      const acpPrompt = await peer.request('session/prompt', {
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
      expect((await peer.request('session/close', { sessionId: a.sessionId })).error, 'ACP M close settles').toBeUndefined()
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
      await nativeS.close()
    }
    primary = { sessionId: a.sessionId, siblingSessionId: b.sessionId }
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
  const restoreEnv = preserveNativeEnvironment()
  try {
    process.env.HOME = scene.installation.base.env.HOME
    process.env.DSH_HOME = scene.installation.dshHome
    process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
    await loadNativeEntryForTest(scene)

    // Real legacy (keyless) blocking Question and a genuine current callback
    // failure share one Host but keep independent roots/Sessions.
    const questionHost = await scene.startHost({ scenario: 'question' })
    try {
    // Real legacy (keyless) blocking Question: the optional official callId is
    // absent, yet the ordinary invocation is claimed and answerable.
    {
      let client: NativeClient | undefined
      try {
        const requests: Array<Parameters<NonNullable<NativeAttachOptions['onQuestion']>>[0]> = []
        const gate = Promise.withResolvers<Awaited<ReturnType<NonNullable<NativeAttachOptions['onQuestion']>>>>()
        let session: NativeSession | undefined
        client = await attach(scene, questionHost, { onQuestion: async request => {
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
        const hostRequest = await fixtureHelpers.waitForC1WorkEvent(questionHost.workloadRoot!,
          event => event.kind === 'question-request' && event.sessionId === sessionId,
          'keyless Host question-request')
        expect(hostRequest.callId, 'the real legacy Host request omits callId').toBeUndefined()
        expect(ok(await client.status(), 'keyless Question pending status').pendingInteractions).toBe(1)
        gate.resolve({ answers: [{ id: 'c1-question', selected: ['Proceed'] }] })
        const settled = await fixtureHelpers.waitForC1WorkEvent(questionHost.workloadRoot!,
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
      } finally {
        await client?.close()
      }
    }

    // Genuine current callback failures still fail closed: a current throw
    // must produce one Host failure and must not be retried or swallowed.
    {
      let client: NativeClient | undefined
      try {
        let calls = 0
        client = await attach(scene, questionHost, { onQuestion: async () => {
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
      } finally {
        await client?.close()
      }
    }
    } finally {
      await scene.stopHost(questionHost)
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
    restoreEnv()
    await scene.dispose()
  }
})

test('preserves official interactions across session handle withdrawal', { timeout: 900_000 }, async () => {
  const scene = await createSplitProcessScene()
  const restoreEnv = preserveNativeEnvironment()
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
    // The no-successor branch then reuses the SAME Host with a fresh Session.
    const host = await scene.startHost({ scenario: 'question' })
    try {
    {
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
      } finally {
        qMux?.dispose()
        await client?.close()
      }
    }

    // No-successor branch: the only handle closes, the still-pending official
    // invocation is retained with no callback; a newly opened exact handle
    // receives that same invocation and settles it.
    {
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
      } finally {
        await client?.close()
      }
    }
    } finally {
      await scene.stopHost(host)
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
        expect(readFileSync(join(host.workloadRoot!, 'approval-allow.marker'), 'utf8')).toBe('c1-approval-allow')
        await waitForTurnEnd(scene, sessionId, Number(nearestTurnStart(durableEvents(scene, sessionId), asked).data?.turn),
          'keyed Approval withdrawal turn/end')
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
  } finally {
    globalThis.fetch = originalFetch
    restoreEnv()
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

async function exitTuiForTest(tui: SplitProcessClient, label: string): Promise<void> {
  if (!tui.closed) {
    await tui.signal('SIGTERM')
    await tui.waitForExit(30_000)
  }
  await tui.close()
  void label
}

test('preserves pending interactions across native root startup and replacement', { timeout: 900_000 }, async () => {
  const scene = await createSplitProcessScene()
  const restoreEnv = preserveNativeEnvironment()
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
    // Each independent invocation uses a fresh sessionless TUI peer.
    // First-prompt activation owns creation and dispatch together; /new
    // publication alone is not the end of the navigation transaction.
    const startPendingPeer = async (label: string, prompt: string) => {
      if (tui !== undefined) {
        await exitTuiForTest(tui, label)
        tui = undefined
      }
      const dirs = clientDirectories(scene, label)
      const peer = await scene.startClient({ label, ...dirs })
      tui = peer
      const sessionId = await submitFirstPrompt(scene, peer, dirs.cwd, prompt, label)
      return { peer, sessionId }
    }
    const first = await startPendingPeer('g2-pending-startup', 'interaction startup acp-question-blocking')
    tui = first.peer
    const firstSessionId = first.sessionId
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
    await firstHandle.close()
    firstHandle = undefined
    await firstClient.close()
    firstClient = undefined

    // Pending startup interruption: a real pending waterfall exists while the
    // held session/list response blocks attach. Terminate the exact old control
    // carrier; attach fails; an unclaimed fresh attach delegates the original
    // request to the existing independent TUI peer.
    {
      const { peer: interruptionSessionIdPeer, sessionId: interruptionSessionId } = await startPendingPeer(
        'g2-startup-interruption', 'interaction startup-interruption acp-question-blocking')
      tui = interruptionSessionIdPeer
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
        await waitFor('interruption fresh exact next wire', () => wireResults.find(result =>
          result.clientId === freshReady.value.clientId
          && result.eventId === freshWaterfall.value.eventId
          && result.outcome === 'next'), value => value !== undefined)
        await tui.type('1')
        await waitForTuiText(tui, 'Review your answer before submit', 'interruption answer review')
        await tui.press('Enter')
        const settled = await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
          event => event.kind === 'question-settled' && event.sessionId === interruptionSessionId,
          'interruption TUI Host settlement')
        expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
        expect(ok(await fresh.status(), 'interruption fresh status').pendingInteractions).toBe(0)
        await waitForTuiTextGone(tui, '[1] Proceed', 'interruption question modal closed')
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
    const { peer: secondSessionIdPeer, sessionId: secondSessionId } = await startPendingPeer(
      'g2-replacement-peer', 'interaction replacement acp-question-blocking')
    tui = secondSessionIdPeer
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
    } finally {
      await secondHandle?.close()
      await secondClient.close()
    }
    // Real peer winner: the TUI answers the same pending invocation while the
    // Native callback is held. The Native callback signal aborts, no Native
    // result is written, and only the peer's Host settlement wins.
    {
      const { peer: thirdSessionIdPeer, sessionId: thirdSessionId } = await startPendingPeer(
        'g2-peer-winner', 'interaction peer-winner acp-question-blocking')
      tui = thirdSessionIdPeer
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
      const { peer: activeSessionIdPeer, sessionId: activeSessionId } = await startPendingPeer(
        'g2-active-close', 'interaction active-close acp-question-blocking')
      tui = activeSessionIdPeer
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
        await settleWithin(defined(activeClose, 'active-close root close'), 'close with noncooperative Question callback')
        expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(event =>
          event.kind === 'question-settled' && event.sessionId === activeSessionId), 'the active root close must leave the Host pending').toBe(false)
        expect(durableEvents(scene, activeSessionId).some(event =>
          event.type === 'user/message' && event.data?.source?.kind === 'user-question-reply'),
        'the active root close must not write a question reply').toBe(false)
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
      const { peer: carrierSessionIdPeer, sessionId: carrierSessionId } = await startPendingPeer(
        'g2-carrier-loss', 'interaction carrier-loss acp-question-blocking')
      tui = carrierSessionIdPeer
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
        const carrierPending = ok(await carrierClient.status(), 'carrier-loss pending status before termination')
        expect(carrierPending.pendingInteractions, 'the carrier root counts the pending invocation before loss').toBe(1)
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
        expect(replacement.transport, 'the replacement generation is connected').toBe('connected')
        // The old root's local pending counter may drop when its generation's
        // forwarded request aborts; the authoritative Host pending fact and the
        // fresh root's same-callId settlement are asserted below.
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
        } finally {
          await freshHandle?.close()
          await fresh.close()
        }
      } finally {
        await carrierHandle?.close().catch(() => undefined)
        await carrierClient?.close().catch(() => undefined)
      }
    }

    await exitTuiForTest(tui, 'g2 pending peer')
    tui = undefined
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
      restoreEnv()
      try {
        await scene.dispose()
      } catch (error) {
        cleanupErrors.push(asError(error))
      }
    }
    if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, 'split-process startup cleanup failed')
  }
})
