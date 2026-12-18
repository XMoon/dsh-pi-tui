import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import compatMatrix from '../../../../src/dsh-compat-matrix.json' with { type: 'json' }
import {
  createSplitProcessScene,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import type {
  NativeAttachOptions,
  NativeClient,
  NativeClientStatus,
  NativeHostIdentity,
} from '../../../../src/app/remote-process/native-client.ts'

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

function methodOf(init: RequestInit | undefined): string | undefined {
  if (typeof init?.body !== 'string') return undefined
  try { return (JSON.parse(init.body) as { method?: unknown }).method as string | undefined } catch { return undefined }
}

function defined<T>(value: T | undefined | null, label: string): T {
  expect(value, label).not.toBeUndefined()
  expect(value, label).not.toBeNull()
  assert(value !== undefined && value !== null)
  return value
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
