/**
 * Installed-package Split-process proof for the public Remote Native Client
 * entry, its explicit hidden login/logout, cache-only attach and exact
 * authenticated identity gate.
 *
 * REAL: the packed `@xmoon76/dsh-pi-tui/native-client` entry, a real installed
 * Host over the official WebServer/Connection/Gateway stack, a real HTTP/WS
 * reverse proxy and the Supervisor-owned hidden PTY. ABSENT: a physical
 * terminal outside the qualification xtermjs PTY.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  startNativeRemoteProxy,
  type NativeRemoteProxy,
} from '../../../support/native-remote-proxy.ts'
import {
  expectRejectionCode,
  installedNativeEntry,
  loadInstalledNativeRemote,
  loginInstalledRemoteViaSupervisor,
  preserveNativeEnvironment,
  remoteAttachOptions,
  startRemoteProxyForHost,
  waitFor,
} from '../../../support/native-remote-fixture.ts'
import type {
  NativeRemoteClient,
} from '../../../../src/app/remote-process/native-client.ts'

test('public Remote login and cache-only attach', { timeout: 600_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let proxy: NativeRemoteProxy | undefined
  let client: NativeRemoteClient | undefined
  let primary: unknown
  try {
    const host = await scene.startHost()
    const origin = String(host.ready.localHost.origin)
    proxy = await startNativeRemoteProxy({ origin, prefix: '/ui/' })
    const { module } = await loadInstalledNativeRemote(scene)
    const baseUrl = proxy.baseUrl
    const expectedInstanceId = String(host.ready.localHost.instanceId)

    // Explicit login is the one hidden-TTY credential path and persists only
    // the real official exchange result.
    const login = await scene.remoteQualificationStart({
      mode: 'native-login',
      baseUrl,
      label: 'native-login',
    })
    expect(login.action).toBe('login')
    expect(login.result?.kind).toBe('persisted')
    expect(login.record.promptObserved).toBe(true)
    expect(login.record.shellPid).not.toBeNull()
    expect(typeof login.record.shellBirth).toBe('string')
    expect(login.record.verifiedTerminal).toEqual({ kind: 'native', code: 0, signal: null })
    expect(login.record.closed).toBe(true)
    expect(JSON.stringify(login.record)).not.toMatch(/token/iu)
    const identity = login.result?.identity
    assert.ok(identity !== undefined)
    expect(identity.kind).toBe('remote')
    expect(identity.scopeId).toBe(scene.scope.scopeId)
    expect(identity.instanceId).toBe(expectedInstanceId)
    expect(identity.buildId).toBe(scene.scope.buildId)
    expect(identity.dshVersion).toBe(scene.scope.dshVersion)
    expect(identity.hostPlatform).toBe(process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux')
    expect(JSON.stringify(login)).not.toMatch(/\b(token|cookie)\b/iu)

    const cachePath = join(scene.installation.dshHome, 'pi-tui-remote', 'credentials.json')
    expect(existsSync(cachePath), 'explicit login persisted no official cache').toBe(true)
    expect(statSync(cachePath).mode & 0o777).toBe(0o600)

    // Every identity probe used explicit schema 2 through the real proxy; no
    // request carried a token query and the cookie never leaked into metadata.
    const identityRequests = proxy.observations.filter(
      observation => observation.type === 'http_request' && observation.upstreamPath === '/api/pi-tui.remote-host',
    )
    expect(identityRequests.length).toBeGreaterThan(0)
    for (const request of identityRequests) {
      expect(request.path).toBe('/ui/api/pi-tui.remote-host')
      expect(request.queryKeys).toEqual(['schema'])
      expect(request.cookiePresent).toBe(true)
    }

    // A second explicit login with the fresh cache is already-authenticated,
    // does not prompt and adds no exchange.
    const exchangesBefore = proxy.observations.filter(
      observation => observation.type === 'http_request' && observation.method === 'POST'
        && observation.upstreamPath !== '/api/$events/result',
    ).length
    const repeated = await scene.remoteQualificationStart({
      mode: 'native-login',
      baseUrl,
      label: 'native-login-fresh',
    })
    expect(repeated.result?.kind).toBe('already-authenticated')
    expect(repeated.result?.identity).toEqual(identity)
    expect(repeated.record.promptObserved).toBe(false)
    const exchangesAfter = proxy.observations.filter(
      observation => observation.type === 'http_request' && observation.method === 'POST'
        && observation.upstreamPath !== '/api/$events/result',
    ).length
    expect(exchangesAfter).toBe(exchangesBefore)

    // Cache-only attach creates a real typed Remote root without a session graph.
    client = await module.attachRemoteNativeClient({
      dshAnchor: scene.installation.anchor,
      profile: 'pi-tui',
      baseUrl,
      expectedScopeId: scene.scope.scopeId,
      expectedInstanceId,
    })
    const status = client.status()
    expect(status.kind, JSON.stringify(status)).toBe('ok')
    if (status.kind === 'ok') {
      expect(status.value.identity).toEqual(identity)
      expect(status.value.sessionAccess).toBe('current')
    }
    await client.close()
    client = undefined

    // Wrong expected identity is refused after real authentication and before
    // any composition.
    await expectRejectionCode(module.attachRemoteNativeClient({
      dshAnchor: scene.installation.anchor,
      profile: 'pi-tui',
      baseUrl,
      expectedInstanceId: '00000000-0000-4000-8000-000000000000',
    }), 'HOST_IDENTITY_MISMATCH')

    // Logout is local-only and idempotent; the removed cache refuses attach
    // without contacting the Host or prompting.
    const removed = await module.logoutNativeRemote({
      dshAnchor: scene.installation.anchor,
      profile: 'pi-tui',
      baseUrl,
    })
    expect(removed).toBe('removed')
    const absent = await module.logoutNativeRemote({
      dshAnchor: scene.installation.anchor,
      profile: 'pi-tui',
      baseUrl,
    })
    expect(absent).toBe('absent')
    const observationsBeforeMissing = proxy.observations.length
    await expectRejectionCode(module.attachRemoteNativeClient({
      dshAnchor: scene.installation.anchor,
      profile: 'pi-tui',
      baseUrl,
      expectedInstanceId,
    }), 'REMOTE_CREDENTIAL_MISSING')
    expect(proxy.observations.length, 'a missing cached credential must not touch the network')
      .toBe(observationsBeforeMissing)

    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await client?.close()
    } catch { /* primary cleanup owns the failure */ }
    try {
      await proxy?.close()
    } catch { /* primary cleanup owns the failure */ }
    restoreEnv()
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'Remote identity qualification and Scene cleanup both failed')
      }
      throw cleanupError
    }
  }
})

test('authenticated identity gates actual Native business admission', { timeout: 600_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let proxy: NativeRemoteProxy | undefined
  let client: NativeRemoteClient | undefined
  let attaching: Promise<NativeRemoteClient> | undefined
  let primary: unknown
  const holds: Array<{ release(): void }> = []
  try {
    let host = await scene.startHost()
    proxy = await startRemoteProxyForHost(scene, host, { prefix: '/ui/' })
    const { module } = await loadInstalledNativeRemote(scene)
    const baseUrl = proxy.baseUrl
    const identity = await loginInstalledRemoteViaSupervisor(scene, baseUrl, { label: 'gate-login' })
    expect(identity.scopeId).toBe(scene.scope.scopeId)

    // Hold both the initial auth identity reply and the transport audit reply:
    // the raw Domain may connect behind the held audit, but the root must not
    // publish or dispatch business before the authenticated tuple is admitted.
    const authHold = proxy.holdNextIdentityResponse()
    const auditHold = proxy.holdNextIdentityResponse()
    holds.push(authHold, auditHold)
    let attachSettled = false
    attaching = module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))
      .then((value) => { attachSettled = true; return value })
    await authHold.whenHeld
    expect(attachSettled).toBe(false)
    expect(proxy.observations.some(observation => observation.type === 'ws_upgrade'))
      .toBe(false)
    authHold.release()
    await auditHold.whenHeld
    await waitFor('raw Domain connection behind held audit', () => proxy!.observations.some(observation => observation.type === 'ws_upgrade'), value => value, 30_000)
    expect(attachSettled, 'the root published before audited identity admission completed').toBe(false)
    const businessMutationsWhileHeld = proxy.observations.filter(
      observation => observation.type === 'http_request' && observation.method === 'POST'
        && /(?:create|prompt|fork|rename|result|schedule|mcp)/u.test(observation.upstreamPath ?? ''),
    )
    expect(businessMutationsWhileHeld, 'a business mutation dispatched before identity admission').toEqual([])
    auditHold.release()
    client = await attaching
    attaching = undefined
    const admitted = client.status()
    expect(admitted.kind).toBe('ok')
    if (admitted.kind === 'ok') {
      expect(admitted.value.identity).toEqual(identity)
      expect(admitted.value.sessionAccess).toBe('current')
    }

    // Real Host business state is reached only after that admission.
    const workspacePath = join(scene.workDir, 'remote-gate-workspace')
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
    const info = await client.readSessionInfo(created.value.sessionId)
    expect(info.kind, JSON.stringify(info)).toBe('ok')
    await client.close()
    client = undefined

    // A held auth reply whose authenticated Host instance does not match the
    // caller's expected identity is refused before any raw graph exists.
    const upgradesBeforeMismatch = proxy.observations.filter(observation => observation.type === 'ws_upgrade').length
    const mismatchHold = proxy.holdNextIdentityResponse()
    holds.push(mismatchHold)
    const mismatch = module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl, {
      expectedInstanceId: '00000000-0000-4000-8000-000000000000',
    }))
    await mismatchHold.whenHeld
    mismatchHold.release()
    await expectRejectionCode(mismatch, 'HOST_IDENTITY_MISMATCH')
    expect(proxy.observations.filter(observation => observation.type === 'ws_upgrade').length,
      'a rejected expected identity still opened a raw Domain connection').toBe(upgradesBeforeMismatch)

    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const hold of holds) {
      try { hold.release() } catch { /* ignored */ }
    }
    if (attaching !== undefined) {
      try {
        const late = await attaching
        await late.close()
      } catch { /* primary cleanup owns failure */ }
    }
    try { await client?.close() } catch { /* primary cleanup owns failure */ }
    try { await proxy?.close() } catch { /* primary cleanup owns failure */ }
    restoreEnv()
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'Remote admission qualification and Scene cleanup both failed')
      }
      throw cleanupError
    }
  }
})

test('same Host reconnect and root lifetime', { timeout: 600_000 }, async () => {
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
    const identity = await loginInstalledRemoteViaSupervisor(scene, baseUrl, { label: 'reconnect-login' })
    client = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))
    const workspacePath = join(scene.workDir, 'remote-reconnect-workspace')
    mkdirSync(workspacePath, { recursive: true, mode: 0o700 })
    const workspace = await client.createWorkspace(workspacePath)
    expect(workspace.kind).toBe('committed')
    if (workspace.kind !== 'committed') throw new Error('unreachable')
    const created = await client.createSession({
      workspaceId: workspace.value.workspace.workspaceId,
      agentPreset: 'standard',
    })
    expect(created.kind).toBe('committed')
    if (created.kind !== 'committed') throw new Error('unreachable')
    const sessionId = created.value.sessionId
    const opened = await client.openSession(sessionId)
    expect(opened.kind).toBe('ok')
    if (opened.kind !== 'ok') throw new Error('unreachable')
    const session = opened.value
    const initialStatus = client.status()
    expect(initialStatus.kind).toBe('ok')
    if (initialStatus.kind === 'ok') {
      expect(initialStatus.value.identity).toEqual(identity)
      expect(initialStatus.value.sessionAccess).toBe('current')
    }
    const transitions: string[] = []
    const unsubscribe = client.subscribeStatus((result) => {
      transitions.push(result.kind === 'ok'
        ? `ok:${result.value.sessionAccess}:${String(result.value.generationId ?? 'none')}`
        : `${result.kind}:${result.code}`)
    })
    const identityProbesBefore = proxy.observations.filter(
      observation => observation.type === 'http_request' && observation.upstreamPath === '/api/pi-tui.remote-host',
    ).length
    const upgradesBefore = proxy.observations.filter(observation => observation.type === 'ws_upgrade').length
    const terminated = proxy.terminateMuxSockets()
    expect(terminated).toBeGreaterThan(0)
    await waitFor('same Host reconnect identity re-probe', () => proxy!.observations.filter(
      observation => observation.type === 'http_request' && observation.upstreamPath === '/api/pi-tui.remote-host',
    ).length, count => count > identityProbesBefore, 60_000)
    await waitFor('same Host mux reconnect', () => proxy!.observations.filter(
      observation => observation.type === 'ws_upgrade',
    ).length, count => count > upgradesBefore, 60_000)
    await waitFor('root expired after raw generation replacement', () => client!.status(), result =>
      result.kind === 'unavailable'
      || (result.kind === 'ok' && result.value.sessionAccess === 'expired'), 60_000)
    const expired = client.status()
    expect(expired.kind === 'unavailable' || (expired.kind === 'ok' && expired.value.sessionAccess === 'expired')).toBe(true)
    expect(transitions.length, 'status subscribers observed no transition').toBeGreaterThan(0)
    const oldPrompt = await session.prompt({ content: [{ type: 'text', text: 'stale root prompt' }] })
    expect(oldPrompt.kind, JSON.stringify(oldPrompt)).not.toBe('accepted')
    if (oldPrompt.kind !== 'accepted') expect(oldPrompt.code).toBe('NATIVE_GENERATION_STALE')
    const reopened = await client.openSession(sessionId)
    expect(reopened.kind, JSON.stringify(reopened)).toBe('stale')
    if (reopened.kind === 'stale') expect(reopened.code).toBe('NATIVE_GENERATION_STALE')
    await waitFor('new audited generation root read', () => client!.listWorkspaces(), result => result.kind === 'ok', 60_000)
    const workspaces = await client.listWorkspaces()
    expect(workspaces.kind).toBe('ok')
    const closing = client.close()
    expect(client.close(), 'close is idempotent and returns the same settlement').toBe(closing)
    await closing
    const closed = client.status()
    expect(closed.kind).toBe('ok')
    if (closed.kind === 'ok') {
      expect(closed.value.transport).toBe('closed')
      expect(closed.value.sessionAccess).toBe('closed')
      expect(closed.value.generationId).toBeUndefined()
    }
    unsubscribe()
    client = undefined
    // The same Node realm is free again after exact cleanup and can attach a
    // fresh root with the original pinned identity.
    const fresh = await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))
    const freshStatus = fresh.status()
    expect(freshStatus.kind).toBe('ok')
    if (freshStatus.kind === 'ok') {
      expect(freshStatus.value.identity).toEqual(identity)
      expect(freshStatus.value.sessionAccess).toBe('current')
    }
    await fresh.close()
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
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'Remote reconnect qualification and Scene cleanup both failed')
      }
      throw cleanupError
    }
  }
})

interface RootChildOutcome {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly messages: Record<string, unknown>[]
  readonly stderr: string
}

const TWO_ROOT_CHILD_SCRIPT = [
  "import { pathToFileURL } from 'node:url'",
  "const module = await import(process.env.REMOTE_ENTRY_URL)",
  "const inbox = []",
  "const waiters = []",
  "process.on('message', message => { if (waiters.length > 0) waiters.shift()(message); else inbox.push(message) })",
  "const next = () => new Promise(resolve => { if (inbox.length > 0) resolve(inbox.shift()); else waiters.push(resolve) })",
  "let client",
  "let handle",
  "try {",
  "  client = await module.attachRemoteNativeClient({",
  "    dshAnchor: process.env.REMOTE_ANCHOR,",
  "    profile: 'pi-tui',",
  "    baseUrl: process.env.REMOTE_BASE_URL,",
  "    expectedScopeId: process.env.REMOTE_SCOPE,",
  "    expectedInstanceId: process.env.REMOTE_INSTANCE,",
  "  })",
  "  process.send({ type: 'attached', status: client.status().kind })",
  "  for (;;) {",
  "    const command = await next()",
  "    if (command.type === 'create') {",
  "      const workspace = await client.createWorkspace(command.workspacePath)",
  "      if (workspace.kind !== 'committed') throw new Error('createWorkspace ' + JSON.stringify(workspace))",
  "      const created = await client.createSession({ workspaceId: workspace.value.workspace.workspaceId, agentPreset: 'standard' })",
  "      if (created.kind !== 'committed') throw new Error('createSession ' + JSON.stringify(created))",
  "      process.send({ type: 'created', workspaceId: workspace.value.workspace.workspaceId, sessionId: created.value.sessionId })",
  "    } else if (command.type === 'open') {",
  "      const opened = await client.openSession(command.sessionId)",
  "      if (opened.kind !== 'ok') throw new Error('openSession ' + JSON.stringify(opened))",
  "      handle = opened.value",
  "      process.send({ type: 'opened' })",
  "    } else if (command.type === 'snapshot') {",
  "      const snapshot = handle.snapshot()",
  "      process.send({ type: 'snapshot-result', kind: snapshot.kind, code: snapshot.code ?? null })",
  "    } else if (command.type === 'rename') {",
  "      const renamed = await handle.rename(command.title)",
  "      process.send({ type: 'rename-result', kind: renamed.kind, code: renamed.code ?? null })",
  "    } else if (command.type === 'close-handle') {",
  "      await handle.close()",
  "      handle = undefined",
  "      process.send({ type: 'handle-closed' })",
  "    } else if (command.type === 'wait-expired') {",
  "      const deadline = Date.now() + 60000",
  "      for (;;) {",
  "        const status = client.status()",
  "        if (status.kind === 'unavailable' || (status.kind === 'ok' && status.value.sessionAccess !== 'current')) {",
  "          process.send({ type: 'expired', statusKind: status.kind, sessionAccess: status.kind === 'ok' ? status.value.sessionAccess : null, code: status.kind === 'unavailable' ? status.code : null })",
  "          break",
  "        }",
  "        if (Date.now() >= deadline) throw new Error('root did not expire')",
  "        await new Promise(resolve => setTimeout(resolve, 25))",
  "      }",
  "    } else if (command.type === 'prompt-stale') {",
  "      const result = await handle.prompt({ content: [{ type: 'text', text: 'stale prompt' }] })",
  "      process.send({ type: 'prompt-result', kind: result.kind, code: result.code ?? null })",
  "    } else if (command.type === 'open-stale') {",
  "      const result = await client.openSession(command.sessionId)",
  "      process.send({ type: 'open-result', kind: result.kind, code: result.code ?? null })",
  "    } else if (command.type === 'close-client') {",
  "      await client.close()",
  "      client = undefined",
  "      process.send({ type: 'client-closed' })",
  "    } else if (command.type === 'exit') {",
  "      break",
  "    }",
  "  }",
  "  if (handle !== undefined) await handle.close()",
  "  if (client !== undefined) await client.close()",
  "  process.exit(0)",
  "} catch (error) {",
  "  process.send({ type: 'error', code: typeof error?.code === 'string' ? error.code : null, message: String(error?.message ?? error) })",
  "  try { if (handle !== undefined) await handle.close() } catch {}",
  "  try { if (client !== undefined) await client.close() } catch {}",
  "  process.exit(1)",
  "}",
].join('\n')

async function spawnRootChild(scene: SplitProcessScene, baseUrl: string, instanceId: string, label: string): Promise<{
  readonly child: ReturnType<typeof spawn>
  readonly stderr: () => string
  readonly send: (message: Record<string, unknown>) => void
  readonly expectMessage: (type: string, timeoutMs?: number) => Promise<Record<string, unknown>>
  readonly exit: Promise<RootChildOutcome>
}> {
  const queued: Record<string, unknown>[] = []
  const waiters: Array<{
    type: string
    resolve: (message: Record<string, unknown>) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
  }> = []
  let stderr = ''
  const child = spawn(process.execPath, ['--input-type=module', '--eval', TWO_ROOT_CHILD_SCRIPT], {
    env: {
      ...process.env,
      HOME: scene.installation.base.env.HOME,
      DSH_HOME: scene.installation.dshHome,
      SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
      REMOTE_ENTRY_URL: pathToFileURL(installedNativeEntry(scene)).href,
      REMOTE_ANCHOR: scene.installation.anchor,
      REMOTE_BASE_URL: baseUrl,
      REMOTE_SCOPE: scene.scope.scopeId,
      REMOTE_INSTANCE: instanceId,
      REMOTE_CHILD_LABEL: label,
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
  const exit = new Promise<RootChildOutcome>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${label}: root child timed out; stderr=${stderr}`))
    }, 180_000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, messages: [...queued], stderr })
    })
  })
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

test('two public roots and exact retirement', { timeout: 600_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let proxy: NativeRemoteProxy | undefined
  let childA: Awaited<ReturnType<typeof spawnRootChild>> | undefined
  let childB: Awaited<ReturnType<typeof spawnRootChild>> | undefined
  let primary: unknown
  try {
    const host = await scene.startHost()
    proxy = await startRemoteProxyForHost(scene, host, { prefix: '/ui/' })
    const baseUrl = proxy.baseUrl
    const identity = await loginInstalledRemoteViaSupervisor(scene, baseUrl, { label: 'two-roots-login' })
    const instanceId = String(host.ready.localHost.instanceId)
    childA = await spawnRootChild(scene, baseUrl, instanceId, 'root-a')
    await childA.expectMessage('attached')
    const workspacePath = join(scene.workDir, 'remote-two-roots-workspace')
    mkdirSync(workspacePath, { recursive: true, mode: 0o700 })
    childA.send({ type: 'create', workspacePath })
    const created = await childA.expectMessage('created')
    const sessionId = String(created.sessionId)
    childA.send({ type: 'open', sessionId })
    await childA.expectMessage('opened')

    childB = await spawnRootChild(scene, baseUrl, instanceId, 'root-b')
    await childB.expectMessage('attached')
    childB.send({ type: 'open', sessionId })
    await childB.expectMessage('opened')
    // Closing A's retained handle releases only A's reference; B remains usable.
    childA.send({ type: 'close-handle' })
    await childA.expectMessage('handle-closed')
    childB.send({ type: 'snapshot' })
    const snapshot = await childB.expectMessage('snapshot-result')
    expect(snapshot.kind, JSON.stringify(snapshot)).toBe('ok')
    childB.send({ type: 'rename', title: 'roots remain independent' })
    const renamed = await childB.expectMessage('rename-result')
    expect(renamed.kind, JSON.stringify(renamed)).toBe('committed')
    // Closing root A leaves root B fully functional.
    childA.send({ type: 'close-client' })
    await childA.expectMessage('client-closed')
    childA.send({ type: 'exit' })
    const exitA = await childA.exit
    expect({ code: exitA.code, signal: exitA.signal }).toEqual({ code: 0, signal: null })
    childA = undefined
    childB.send({ type: 'snapshot' })
    const snapshotAfterA = await childB.expectMessage('snapshot-result')
    expect(snapshotAfterA.kind).toBe('ok')

    // Terminating the real mux retires B's original raw generation; the
    // retained reference becomes stale synchronously and cannot be revived.
    expect(proxy.terminateMuxSockets()).toBeGreaterThan(0)
    childB.send({ type: 'wait-expired' })
    const expired = await childB.expectMessage('expired')
    expect(expired.statusKind === 'unavailable' || expired.sessionAccess === 'expired').toBe(true)
    childB.send({ type: 'prompt-stale' })
    const stalePrompt = await childB.expectMessage('prompt-result')
    expect(stalePrompt.kind, JSON.stringify(stalePrompt)).not.toBe('accepted')
    expect(stalePrompt.code).toBe('NATIVE_GENERATION_STALE')
    childB.send({ type: 'open-stale', sessionId })
    const staleOpen = await childB.expectMessage('open-result')
    expect(staleOpen.kind).toBe('stale')
    expect(staleOpen.code).toBe('NATIVE_GENERATION_STALE')
    childB.send({ type: 'close-client' })
    await childB.expectMessage('client-closed')
    childB.send({ type: 'exit' })
    const exitB = await childB.exit
    expect({ code: exitB.code, signal: exitB.signal }).toEqual({ code: 0, signal: null })
    childB = undefined
    expect(identity.instanceId).toBe(instanceId)
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const child of [childA, childB]) {
      if (child === undefined) continue
      try { child.child.kill('SIGKILL') } catch { /* ignored */ }
      await child.exit.catch(() => undefined)
    }
    try { await proxy?.close() } catch { /* primary cleanup owns failure */ }
    restoreEnv()
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'two-root qualification and Scene cleanup both failed')
      }
      throw cleanupError
    }
  }
})

test('worker disconnect reclaims a registered Remote qualification before root removal', { timeout: 300_000 }, async () => {
  const fixtureUrl = pathToFileURL(join(process.cwd(), 'test', 'support', 'split-process-fixture.ts')).href
  const script = [
    "const { createSplitProcessScene } = await import(process.env.DISCONNECT_FIXTURE_URL)",
    "const scene = await createSplitProcessScene()",
    "try {",
    "  await scene.startHost()",
    "  process.stdout.write('STAGE host\\n')",
    "  const pending = scene.remoteQualificationStart({ mode: 'native-login', baseUrl: 'http://127.0.0.1:9/', label: 'disconnect' })",
    "  pending.catch(() => undefined)",
    "  let receipt",
    "  let qualification",
    "  const deadline = Date.now() + 120000",
    "  for (;;) {",
    "    receipt = await scene.readSupervisorReceipt()",
    "    qualification = (receipt.remoteQualifications || []).find(entry => entry.label === 'disconnect' && entry.openedAt && entry.closed !== true)",
    "    if (qualification !== undefined) break",
    "    if (Date.now() >= deadline) throw new Error('the Remote qualification terminal was not registered')",
    "    await new Promise(resolve => setTimeout(resolve, 100))",
    "  }",
    "  process.stdout.write('STAGE qualification\\n')",
    "  process.stdout.write('READY ' + JSON.stringify({",
    "    tmpBase: scene.tmpBase,",
    "    runId: receipt.runId,",
    "    sceneRoot: scene.workDir,",
    "    supervisorPid: receipt.supervisor.pid,",
    "    shellPid: qualification.shellPid,",
    "  }) + '\\n')",
    "  setInterval(() => {}, 1000)",
    "} catch (error) {",
    "  process.stdout.write('ERROR ' + String(error?.stack ?? error) + '\\n')",
    "  process.exit(1)",
    "}",
  ].join('\n')
  const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    env: { ...process.env, DISCONNECT_FIXTURE_URL: fixtureUrl },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', chunk => { stdout += String(chunk) })
  child.stderr?.on('data', chunk => { stderr += String(chunk) })
  let childExited = false
  child.once('exit', () => { childExited = true })
  try {
    const ready = await waitFor('disconnect worker READY', () => stdout,
      text => text.split('\n').some(line => line.startsWith('READY ') || line.startsWith('ERROR ')) || childExited, 60_000)
    const line = ready.split('\n').find(entry => entry.startsWith('READY ') || entry.startsWith('ERROR '))
    assert.ok(line !== undefined && line.startsWith('READY '), `disconnect worker failed: ${stdout}\n${stderr}`)
    const facts = JSON.parse(line.slice('READY '.length)) as {
      readonly tmpBase: string
      readonly runId: string
      readonly sceneRoot: string
      readonly supervisorPid: number
      readonly shellPid: number
    }
    expect(Number.isInteger(facts.shellPid) && facts.shellPid > 0).toBe(true)
    expect(existsSync(facts.sceneRoot), 'the Scene root was already removed before terminal registration').toBe(true)
    process.kill(child.pid!, 'SIGKILL')
    await new Promise<void>(resolve => child.once('exit', () => resolve()))
    const receiptPath = join(facts.tmpBase, 'split-resources', `${facts.runId}.json`)
    const terminalReceipt = await waitFor('supervisor cleanup receipt after worker kill', () => {
      try {
        return JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, any>
      } catch {
        return undefined
      }
    }, receipt => receipt !== undefined
      && (receipt.phase === 'ABORTED_CLEAN' || receipt.phase === 'NOT_QUIESCED' || receipt.phase === 'FINALIZED'), 120_000)
    assert.ok(terminalReceipt !== undefined, 'the disconnect cleanup wrote no terminal receipt')
    expect(terminalReceipt.phase, JSON.stringify(terminalReceipt.cleanup ?? {})).toBe('ABORTED_CLEAN')
    expect(terminalReceipt.cleanup?.sceneRootRemoved).toBe(true)
    const qualifications = terminalReceipt.remoteQualifications as Array<Record<string, any>>
    expect(qualifications).toHaveLength(1)
    const qualification = qualifications[0]!
    expect(qualification.label).toBe('disconnect')
    expect(qualification.openedAt).toBeDefined()
    expect(qualification.closed, 'the registered Remote terminal was not closed before cleanup completed').toBe(true)
    expect(qualification.verifiedTerminal, 'the Remote terminal has no verified terminal fact').toBeDefined()
    expect(qualification.verifiedTerminal.kind).toBe('reclaimed')
    expect(existsSync(facts.sceneRoot), 'the Scene root survived a clean cleanup').toBe(false)
    let shellAlive = true
    try {
      process.kill(facts.shellPid, 0)
      shellAlive = true
    } catch {
      shellAlive = false
    }
    expect(shellAlive, 'the registered qualification shell is still alive after cleanup').toBe(false)
    let supervisorAlive = true
    for (let attempt = 0; attempt < 100 && supervisorAlive; attempt += 1) {
      try {
        process.kill(facts.supervisorPid, 0)
        supervisorAlive = true
        await new Promise(resolve => setTimeout(resolve, 50))
      } catch {
        supervisorAlive = false
      }
    }
    expect(supervisorAlive, 'the Supervisor did not exit after worker-disconnect cleanup').toBe(false)
  } finally {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
})
