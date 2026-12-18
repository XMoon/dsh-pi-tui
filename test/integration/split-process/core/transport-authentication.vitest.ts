/**
 * Split-process business qualification: the real authenticated Host transport,
 * the official HTTP/WebSocket admission fence, Workspace Remote ownership and
 * the qualification Client transport lifecycle.
 */

import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test } from 'vitest'
import {
  assertClientHostMatchesPublished,
  assertNoSecret,
  assertPublishedHostMatchesKernel,
  assertWitnessIdentityLive,
  closeMuxSocket,
  exchangeCookie,
  muxAttempt,
  muxSocketClosed,
  muxSocketOpen,
  openMuxSocket,
  rawHttpRequest,
  readAuthenticatedIdentity,
  readScopeFiles,
} from '../../../support/split-process-authentication.ts'
import {
  createSplitProcessScene,
  type DiscoveryRefusal,
  type QualificationClientHandle,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

function expectSameBytes(actualPath: string, expected: Buffer, label: string): void {
  const actual = readFileSync(actualPath)
  expect(actual.length === expected.length && actual.equals(expected), `${label}: the bytes changed`).toBe(true)
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

async function waitFor(
  predicate: () => Promise<boolean>,
  label: string,
  timeoutMs = 120_000,
): Promise<void> {
  await waitForValue(async () => (await predicate()) ? true : undefined, label, timeoutMs)
}

async function waitForValue<T>(
  probe: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 120_000,
): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: timed out after ${String(timeoutMs)}ms`)
    await sleep(50)
  }
}

/** A genuinely closed loopback port: never a random external endpoint. */
async function closedLoopbackOrigin(): Promise<string> {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the loopback listener has no port')
  await new Promise<void>((resolve, reject) => server.close(error => error === undefined ? resolve() : reject(error)))
  return `http://127.0.0.1:${String(address.port)}`
}

interface PrivateFileSnapshot {
  bytes: Buffer
  mode: number
}

function savePrivateFile(path: string): PrivateFileSnapshot {
  return { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 }
}

function restorePrivateFile(path: string, snapshot: PrivateFileSnapshot): void {
  writeFileSync(path, snapshot.bytes, { mode: snapshot.mode })
  chmodSync(path, snapshot.mode)
}

function writePrivateJson(path: string, value: Record<string, any>): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

function workspaceRequestEnvelope(relativePath: string): string {
  return JSON.stringify({
    type: 'client-request',
    rpcId: 'workspace-admission',
    method: 'workspace/create',
    payload: { args: { request: { path: relativePath } } },
  })
}

async function assertAuthenticatedHost(scene: SplitProcessScene, host: SplitProcessHostHandle): Promise<string> {
  const files = readScopeFiles(scene.installation.dshHome, scene.scope.scopeId)
  assertPublishedHostMatchesKernel(files.registry as never, 'the published registry')
  const cookie = await exchangeCookie(host.ready.localHost.origin, files.launch)
  const identity = await readAuthenticatedIdentity(host.ready.localHost.origin, cookie, 'the authenticated identity')
  assertClientHostMatchesPublished(identity.identity as never, files.registry as never, 'the authenticated identity')
  return cookie
}

async function waitForFrame(
  client: SplitProcessClient,
  text: string,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (frame.includes(text)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the current frame never showed ${JSON.stringify(text)}; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

async function waitForFrameGone(
  client: SplitProcessClient,
  text: string,
  label: string,
  timeoutMs = 120_000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (!frame.includes(text)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: ${JSON.stringify(text)} stayed on the current frame for ${String(timeoutMs)}ms`)
    }
    await sleep(50)
  }
}

test('authenticates the installed Host and rejects unauthenticated HTTP and duplicate mux peers', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  try {
    const host = await scene.startHost()
    const [client] = await scene.startQualificationClients({ mode: 'attach' })
    const ready = await scene.waitEntryRecord(client!, { m4a0: 'ready' })
    expect(ready.transport).toBe('connected')
    expect(ready.surfaceMounted).toBe(false)
    expect(ready.sessionOpen).toBe(false)
    expect(Number.isInteger(ready.generationId)).toBe(true)
    expect(ready.host.hostPid).toBe(host.ready.localHost.hostPid)
    assertClientHostMatchesPublished(ready.host as never, host.ready.localHost as never, 'the qualification Client ready')

    const origin = host.ready.localHost.origin
    const files = readScopeFiles(scene.installation.dshHome, scene.scope.scopeId)
    expect(statSync(files.scopeDir).mode & 0o777).toBe(0o700)
    expect(files.registryMode).toBe(0o600)
    expect(files.launchMode).toBe(0o600)
    const token = new URL(files.launch.connectUrl).searchParams.get('token')
    expect(typeof token).toBe('string')
    expect(files.launch.instanceId).toBe(files.registry.instanceId)
    expect(files.launch.schema).toBe(1)
    const launchText = readFileSync(files.launchPath, 'utf8')
    const registryText = readFileSync(files.registryPath, 'utf8')
    expect(launchText.includes(String(host.ready.localHost.instanceId))).toBe(true)
    for (const forbidden of ['token', 'connectUrl', 'cookie']) {
      expect(registryText.includes(forbidden)).toBe(false)
    }

    // The official admission fence on the identity route.
    const noToken = await rawHttpRequest(origin, { path: '/connect' })
    expect(noToken.status).toBe(401)
    expect(Boolean(noToken.headers['set-cookie'])).toBe(false)
    const wrongToken = await rawHttpRequest(origin, { path: '/connect?token=deadbeef&interactions=answer' })
    expect(wrongToken.status).toBe(401)
    const fakeCookie = await rawHttpRequest(origin, {
      path: '/api/pi-tui.local-host',
      headers: { cookie: 'dsh_session=deadbeef' },
    })
    expect(fakeCookie.status).toBe(401)
    const wrongHost = await rawHttpRequest(origin, {
      path: '/api/pi-tui.local-host',
      headers: { host: 'evil.example' },
    })
    expect(wrongHost.status).toBe(403)
    const wrongOrigin = await rawHttpRequest(origin, {
      path: '/api/pi-tui.local-host',
      headers: { origin: 'http://evil.example' },
    })
    expect(wrongOrigin.status).toBe(403)
    const unauthenticated = await rawHttpRequest(origin, { path: '/api/pi-tui.local-host' })
    expect([401, 403]).toContain(unauthenticated.status)
    expect(unauthenticated.body.includes(String(files.registry.instanceId))).toBe(false)

    const validCookie = await exchangeCookie(origin, files.launch)
    const identity = await readAuthenticatedIdentity(origin, validCookie, 'the authenticated identity')
    assertClientHostMatchesPublished(identity.identity as never, files.registry as never, 'the authenticated identity')
    assertNoSecret(JSON.stringify(await scene.entryRecords(client!)), [String(token), validCookie], 'the Client records')

    // The SAME fence must protect the official Workspace Remote namespace.
    const workspaceRoute = '/api/workspace/create'
    const workspaceEnvelope = workspaceRequestEnvelope('split-process/relative-not-absolute')
    const unauthenticatedWorkspace = await rawHttpRequest(origin, {
      path: workspaceRoute,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: workspaceEnvelope,
    })
    expect([401, 403]).toContain(unauthenticatedWorkspace.status)
    const fakeCookieWorkspace = await rawHttpRequest(origin, {
      path: workspaceRoute,
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'dsh_session=deadbeef' },
      body: workspaceEnvelope,
    })
    expect(fakeCookieWorkspace.status).toBe(401)
    const wrongOriginWorkspace = await rawHttpRequest(origin, {
      path: workspaceRoute,
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: workspaceEnvelope,
    })
    expect(wrongOriginWorkspace.status).toBe(403)
    for (const refused of [unauthenticatedWorkspace, fakeCookieWorkspace, wrongOriginWorkspace]) {
      expect(refused.body.includes('workspace/invalid-path')).toBe(false)
    }
    const ownerWorkspace = await rawHttpRequest(origin, {
      path: workspaceRoute,
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: validCookie },
      body: workspaceEnvelope,
    })
    expect(ownerWorkspace.status).toBe(200)
    const ownerEnvelope = JSON.parse(ownerWorkspace.body) as Record<string, any>
    expect(ownerEnvelope.result?.ok).toBe(false)
    expect(ownerEnvelope.result?.error?.code).toBe('workspace/invalid-path')

    // The real mux peer admission: one live socket, a duplicate refused with
    // 409, and the released slot refused while the generation is retiring.
    const profilePackage = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui')
    const first = await openMuxSocket(profilePackage, origin, validCookie)
    try {
      const duplicate = await muxAttempt(profilePackage, origin, validCookie)
      expect(duplicate.opened).toBe(false)
      expect(duplicate.status).toBe(409)
      expect(muxSocketOpen(profilePackage, first)).toBe(true)
      closeMuxSocket(profilePackage, first)
      await waitFor(async () => muxSocketClosed(profilePackage, first), 'the first mux socket close')
      await waitFor(async () => {
        const attempt = await muxAttempt(profilePackage, origin, validCookie)
        if (attempt.opened) {
          // A re-opened slot after the release is a failure, never a retry.
          if (attempt.socket !== undefined) closeMuxSocket(profilePackage, attempt.socket)
          throw new Error('the released mux slot was reopened instead of refused')
        }
        if (attempt.status === 401) return true
        if (attempt.status === 409) return false
        throw new Error(`the third mux attempt returned ${String(attempt.status)}`)
      }, 'the released mux slot to be refused', 30_000)
    } finally {
      if (!muxSocketClosed(profilePackage, first)) closeMuxSocket(profilePackage, first)
    }

    const clientExit = await scene.finishEntry(client!)
    expect(clientExit.exit).toEqual({ code: 0, signal: null })
    await scene.stopHost(host)
    await scene.assertEntrySeatsFree()
  } catch (error) {
    testError = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (testError !== undefined) {
        throw new AggregateError([testError, asError(cleanupError)],
          'the transport authentication test failed and its Scene cleanup also failed')
      }
      throw new AggregateError([asError(cleanupError)],
        'the transport authentication test passed but its Scene cleanup failed')
    }
  }
})

test('replaces dropped transport generations without retaining wrappers or sockets', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  try {
    const host = await scene.startHost()
    const hostPid = host.ready.localHost.hostPid
    const hostInstanceId = host.ready.localHost.instanceId
    const files = readScopeFiles(scene.installation.dshHome, scene.scope.scopeId)
    const [client] = await scene.startQualificationClients({ mode: 'attach' })
    await scene.waitEntryRecord(client!, { m4a0: 'ready' })
    const baseline = await scene.entryStatus(client!)
    expect(baseline.transport).toBe('connected')
    expect(baseline.activeWrappers).toBe(1)
    expect(baseline.liveSockets).toBe(1)
    let generation = Number(baseline.generationId)
    expect(Number.isInteger(generation)).toBe(true)

    // Each consecutive carrier drop proves the old generation is cleared and
    // replaced by a strictly newer connected generation without leaking wrappers
    // or sockets.
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      const requestId = `drop-generation-${String(cycle)}`
      await scene.qualificationControl(client!, { op: 'qualification-drop-websocket', requestId })
      await scene.waitEntryRecord(client!, { m4a0: 'qualification', op: 'drop-websocket', requestId })
      const cleared = await scene.waitEntryRecord(client!,
        { m4a0: 'qualification', op: 'drop-generation-cleared', requestId }, 30_000)
      expect(cleared.previousGenerationId).toBe(generation)
      const replaced = await waitForValue(async () => {
        const status = await scene.entryStatus(client!)
        return status.transport === 'connected'
          && Number.isInteger(status.generationId)
          && status.generationId > generation
          ? status
          : undefined
      }, `the replacement generation after drop ${String(cycle)}`, 60_000)
      expect(replaced.activeWrappers).toBe(1)
      expect(replaced.liveSockets).toBe(1)
      expect(replaced.host?.instanceId, `drop ${String(cycle)}: the replacement echoed another Host`).toBe(hostInstanceId)
      expect(replaced.host?.hostPid, `drop ${String(cycle)}: the replacement echoed another Host PID`).toBe(hostPid)
      generation = Number(replaced.generationId)
    }

    // The long-lived Client's qualification seat is released before the next
    // single-seat Client starts.
    const clientExit = await scene.finishEntry(client!)
    expect(clientExit.exit).toEqual({ code: 0, signal: null })

    // A retryable refresh interruption on the SAME Host is not a fatal exit.
    const [retryable] = await scene.startQualificationClients({ mode: 'refresh-unresponsive-once' })
    await scene.waitEntryRecord(retryable!, { m4a0: 'ready' })
    const retryableBaseline = await scene.entryStatus(retryable!)
    expect(retryableBaseline.activeWrappers).toBe(1)
    expect(retryableBaseline.liveSockets).toBe(1)
    expect(Number.isInteger(retryableBaseline.generationId)).toBe(true)
    await scene.qualificationControl(retryable!, { op: 'qualification-drop-websocket', requestId: 'retryable-drop' })
    await scene.waitEntryRecord(retryable!, { m4a0: 'qualification', op: 'drop-websocket', requestId: 'retryable-drop' })
    const retryableCleared = await scene.waitEntryRecord(retryable!,
      { m4a0: 'qualification', op: 'drop-generation-cleared', requestId: 'retryable-drop' }, 30_000)
    expect(retryableCleared.previousGenerationId).toBe(retryableBaseline.generationId)
    const recovered = await waitForValue(async () => {
      const status = await scene.entryStatus(retryable!)
      return status.transport === 'connected'
        && Number.isInteger(status.generationId)
        && status.generationId > retryableBaseline.generationId
        ? status
        : undefined
    }, 'the retryable refresh replacement generation', 90_000)
    expect(recovered.activeWrappers).toBe(1)
    expect(recovered.liveSockets).toBe(1)
    expect(recovered.host?.instanceId, 'the retryable replacement echoed another Host').toBe(hostInstanceId)
    expect(recovered.host?.hostPid, 'the retryable replacement echoed another Host PID').toBe(hostPid)
    const retryableExit = await scene.finishEntry(retryable!)
    expect(retryableExit.exit).toEqual({ code: 0, signal: null })

    // A fatal identity change during the SAME refresh path must exit 1, never
    // keep retrying or replace the live Host.
    const [fatal] = await scene.startQualificationClients({ mode: 'identity-changed' })
    await scene.waitEntryRecord(fatal!, { m4a0: 'ready' })
    const launchSnapshot = savePrivateFile(files.launchPath)
    const launch = JSON.parse(launchSnapshot.bytes.toString('utf8')) as Record<string, any>
    try {
      writePrivateJson(files.launchPath, { ...launch, instanceId: randomUUID() })
      await scene.qualificationControl(fatal!, { op: 'qualification-drop-websocket', requestId: 'identity-change-drop' })
      const failure = await scene.waitEntryRecord(fatal!, { m4a0: 'failure' })
      expect(failure.code).toBe('HOST_IDENTITY_MISMATCH')
      const fatalTerminal = await scene.finishEntry(fatal!)
      expect(fatalTerminal.exit).toEqual({ code: 1, signal: null })
      expect(fatalTerminal.cleanupCompleted).toBe(1)
    } finally {
      restorePrivateFile(files.launchPath, launchSnapshot)
    }

    const statusAfter = await scene.hostStatus(host)
    expect(statusAfter.localHost.instanceId).toBe(host.ready.localHost.instanceId)
    expect(statusAfter.localHost.hostPid).toBe(host.ready.localHost.hostPid)
    const [reattached] = await scene.startQualificationClients({ mode: 'attach' })
    const reattachedReady = await scene.waitEntryRecord(reattached!, { m4a0: 'ready' })
    expect(reattachedReady.host.instanceId).toBe(host.ready.localHost.instanceId)
    await scene.finishEntry(reattached!)
    await scene.stopHost(host)
    await scene.assertEntrySeatsFree()
  } catch (error) {
    testError = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (testError !== undefined) {
        throw new AggregateError([testError, asError(cleanupError)],
          'the transport generation test failed and its Scene cleanup also failed')
      }
      throw new AggregateError([asError(cleanupError)],
        'the transport generation test passed but its Scene cleanup failed')
    }
  }
})

test('refuses unsafe or forged Host discovery facts without killing or replacing the live owner', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  try {
    const host = await scene.startHost()
    const files = readScopeFiles(scene.installation.dshHome, scene.scope.scopeId)
    const registrySnapshot = savePrivateFile(files.registryPath)
    const launchSnapshot = savePrivateFile(files.launchPath)
    const registry = JSON.parse(registrySnapshot.bytes.toString('utf8')) as Record<string, any>
    const launch = JSON.parse(launchSnapshot.bytes.toString('utf8')) as Record<string, any>
    const hostPid = host.ready.localHost.hostPid
    const hostInstanceId = host.ready.localHost.instanceId
    const witness = await scene.startIdentityWitness('live-non-host')
    const closedOrigin = await closedLoopbackOrigin()
    const decoyDir = join(scene.workDir, 'discovery-decoys')
    mkdirSync(decoyDir, { recursive: true, mode: 0o700 })
    const assertHostAndWitnessAlive = async (): Promise<void> => {
      const status = await scene.hostStatus(host)
      expect(status.localHost.hostPid).toBe(hostPid)
      expect(status.localHost.instanceId).toBe(hostInstanceId)
      expect(status.services.piTuiHostReady).toBe(true)
      assertWitnessIdentityLive(witness, 'the live dummy witness')
    }
    const runRefusal = async (
      refusal: DiscoveryRefusal,
      expectedCode: string,
      apply: () => void,
      restore: () => void,
      verifyBeforeRestore?: () => void,
    ): Promise<void> => {
      apply()
      try {
        const [client] = await scene.startQualificationClients({ mode: 'discovery-refusal', refusal })
        const failure = await scene.waitEntryRecord(client!, { m4a0: 'failure' })
        expect(failure.code).toBe(expectedCode)
        const terminal = await scene.finishEntry(client!)
        expect(terminal.exit).toEqual({ code: 1, signal: null })
        const facts = await scene.entryRecordFacts(client!)
        expect(facts.records.some(record => record.m4a0 === 'ready')).toBe(false)
        verifyBeforeRestore?.()
      } finally {
        restore()
      }
      await assertHostAndWitnessAlive()
      expect(existsSync(join(scene.scopeDir, 'instance.json'))).toBe(true)
    }
    const writeRegistry = (patch: Record<string, any>): void => {
      writePrivateJson(files.registryPath, { ...registry, ...patch })
    }
    const writeLaunch = (patch: Record<string, any>): void => {
      writePrivateJson(files.launchPath, { ...launch, ...patch })
    }
    const restoreFiles = (): void => {
      restorePrivateFile(files.registryPath, registrySnapshot)
      restorePrivateFile(files.launchPath, launchSnapshot)
    }

    // One authenticated attach proves all admissible existing POSIX modes:
    // discovery must read BOTH private files and retain their owner-chosen modes.
    // Linux also accepts the existing scope mode; Darwin's seat rejects it.
    const scopeMode = statSync(files.scopeDir).mode & 0o777
    const outsideParent = scene.tmpBase
    const outsideChild = `outside-child-${randomUUID()}`
    const outsideAlias = join(scene.workDir, `outside-alias-${randomUUID()}`)
    try {
      chmodSync(files.registryPath, 0o644)
      chmodSync(files.launchPath, 0o644)
      if (process.platform === 'linux') chmodSync(files.scopeDir, 0o755)
      const [client] = await scene.startQualificationClients({ mode: 'attach' })
      const ready = await scene.waitEntryRecord(client!, { m4a0: 'ready' })
      expect(ready.host.instanceId).toBe(hostInstanceId)
      expect(statSync(files.registryPath).mode & 0o777).toBe(0o644)
      expect(statSync(files.launchPath).mode & 0o777).toBe(0o644)
      if (process.platform === 'linux') expect(statSync(files.scopeDir).mode & 0o777).toBe(0o755)

      // The same live Client can exercise the Supervisor's Scene-path fence.
      // The alias must not create a sibling directory outside the Scene.
      symlinkSync(outsideParent, outsideAlias)
      try {
        await expect(scene.qualificationControl(client!, {
          op: 'qualification-host-foundation',
          requestId: 'outside-alias',
          workspacePath: join(outsideAlias, outsideChild),
        })).rejects.toThrow(/inside the Scene root|does not exist/u)
        expect(existsSync(join(outsideParent, outsideChild)), 'the rejected alias created an outside child').toBe(false)
      } finally {
        unlinkSync(outsideAlias)
      }
      await scene.finishEntry(client!)
    } finally {
      chmodSync(files.registryPath, registrySnapshot.mode)
      chmodSync(files.launchPath, launchSnapshot.mode)
      chmodSync(files.scopeDir, scopeMode)
    }
    await assertHostAndWitnessAlive()

    if (process.platform !== 'linux') {
      chmodSync(files.scopeDir, 0o755)
      try {
        await runRefusal('scope-directory', 'SCOPE_DIRECTORY_UNSAFE', () => {}, () => {})
        expect(statSync(files.scopeDir).mode & 0o777).toBe(0o755)
      } finally {
        chmodSync(files.scopeDir, scopeMode)
      }
      await assertHostAndWitnessAlive()
    }

    const registryReal = `${files.registryPath}.real`
    const registryDecoy = join(decoyDir, 'registry-decoy.json')
    await runRefusal('registry-symlink', 'LOCAL_FILE_UNSAFE', () => {
      writeFileSync(registryDecoy, registrySnapshot.bytes, { mode: 0o600 })
      chmodSync(registryDecoy, 0o600)
      renameSync(files.registryPath, registryReal)
      symlinkSync(registryDecoy, files.registryPath)
    }, () => {
      rmSync(files.registryPath, { force: true })
      renameSync(registryReal, files.registryPath)
    }, () => {
      expectSameBytes(registryDecoy, registrySnapshot.bytes, 'the symlink decoy registry')
      expect(statSync(registryDecoy).mode & 0o777).toBe(0o600)
    })

    const launchReal = `${files.launchPath}.real`
    const launchDecoy = join(decoyDir, 'launch-decoy.json')
    await runRefusal('launch-symlink', 'LOCAL_FILE_UNSAFE', () => {
      writeFileSync(launchDecoy, launchSnapshot.bytes, { mode: 0o600 })
      chmodSync(launchDecoy, 0o600)
      renameSync(files.launchPath, launchReal)
      symlinkSync(launchDecoy, files.launchPath)
    }, () => {
      rmSync(files.launchPath, { force: true })
      renameSync(launchReal, files.launchPath)
    }, () => {
      expectSameBytes(launchDecoy, launchSnapshot.bytes, 'the symlink decoy launch')
    })

    await runRefusal('forged-instance', 'HOST_IDENTITY_MISMATCH', () => {
      const forged = randomUUID()
      writeRegistry({ instanceId: forged })
      writeLaunch({ instanceId: forged })
    }, restoreFiles, () => {
      expect(JSON.parse(readFileSync(files.registryPath, 'utf8')).instanceId).not.toBe(hostInstanceId)
      expect(JSON.parse(readFileSync(files.launchPath, 'utf8')).instanceId).not.toBe(hostInstanceId)
    })

    const forgedPidRegistry: Record<string, any> = { ...registry, hostPid: witness.pid }
    if (registry.schema === 1) forgedPidRegistry.hostStarttime = witness.starttime
    else forgedPidRegistry.hostKernelIdentity = witness.kernelIdentity
    await runRefusal('forged-pid', 'HOST_IDENTITY_MISMATCH', () => {
      writePrivateJson(files.registryPath, forgedPidRegistry)
    }, restoreFiles, () => {
      expect(JSON.parse(readFileSync(files.registryPath, 'utf8')).hostPid).toBe(witness.pid)
    })

    const forgedOriginRegistry = { ...registry, origin: closedOrigin }
    const forgedOriginLaunch = {
      ...launch,
      connectUrl: String(launch.connectUrl).replace(String(registry.origin), closedOrigin),
    }
    await runRefusal('forged-origin', 'HOST_UNRESPONSIVE', () => {
      writePrivateJson(files.registryPath, forgedOriginRegistry)
      writePrivateJson(files.launchPath, forgedOriginLaunch)
    }, restoreFiles)

    const dummyOriginRegistry: Record<string, any> = {
      ...forgedPidRegistry,
      origin: closedOrigin,
    }
    await runRefusal('unresponsive-dummy-origin', 'HOST_UNRESPONSIVE', () => {
      writePrivateJson(files.registryPath, dummyOriginRegistry)
      writePrivateJson(files.launchPath, forgedOriginLaunch)
    }, restoreFiles)

    await runRefusal('protocol', 'HOST_PROTOCOL_INCOMPATIBLE', () => {
      writeRegistry({ protocol: 'dsh-pi-tui/local/2' })
    }, restoreFiles)

    const forgedBuild = 'a'.repeat(64)
    await runRefusal('forged-build', 'HOST_IDENTITY_MISMATCH', () => {
      writeRegistry({ buildId: forgedBuild })
    }, restoreFiles, () => {
      expect(JSON.parse(readFileSync(files.registryPath, 'utf8')).buildId).toBe(forgedBuild)
    })

    await runRefusal('wrong-token', 'HOST_AUTH_FAILED', () => {
      const url = new URL(String(launch.connectUrl))
      url.searchParams.set('token', 'deadbeefdeadbeef')
      writeLaunch({ connectUrl: url.href })
    }, restoreFiles)

    // A pristine authenticated attach/readback after every refusal.
    const pristineCookie = await exchangeCookie(host.ready.localHost.origin,
      JSON.parse(readFileSync(files.launchPath, 'utf8')))
    const pristineIdentity = await readAuthenticatedIdentity(host.ready.localHost.origin, pristineCookie,
      'the pristine identity after the refusals')
    expect(pristineIdentity.identity.instanceId).toBe(hostInstanceId)
    await scene.finishIdentityWitness(witness)
    await scene.stopHost(host)
    await scene.assertEntrySeatsFree()
  } catch (error) {
    testError = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (testError !== undefined) {
        throw new AggregateError([testError, asError(cleanupError)],
          'the discovery-refusal test failed and its Scene cleanup also failed')
      }
      throw new AggregateError([asError(cleanupError)],
        'the discovery-refusal test passed but its Scene cleanup failed')
    }
  }
})

test('cancels an installed Client during an in-flight authentication without disturbing the Host or peer', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  let peer: SplitProcessClient | undefined
  let cancelled: QualificationClientHandle | undefined
  let startAttempted = false
  let signalAttempted = false
  let cancelledFinished = false
  let targetTerminalProven = false
  let listener: ReturnType<typeof createHttpServer> | undefined
  let listenerSockets: Set<Socket> = new Set()
  let privateSnapshot: { registryPath: string; registry: PrivateFileSnapshot; launchPath: string; launch: PrivateFileSnapshot } | undefined
  let restored = false

  const restorePrivate = (): void => {
    if (restored || privateSnapshot === undefined) return
    restorePrivateFile(privateSnapshot.registryPath, privateSnapshot.registry)
    restorePrivateFile(privateSnapshot.launchPath, privateSnapshot.launch)
    restored = true
  }
  const closeListener = async (): Promise<void> => {
    if (listener === undefined) return
    const current = listener
    listener = undefined
    current.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      current.close(error => error === undefined ? resolve() : reject(error))
    })
    for (const socket of listenerSockets) socket.destroy()
    listenerSockets = new Set()
  }
  /**
   * Terminate the target through the EXISTING Supervisor-owned signal/close
   * path before restoring the private fixture files. A still-live auth wait is
   * cancelled by the product's own SIGTERM startup-abort chain, never by
   * closing the test listener first.
   */
  const settleCancelledClient = async (): Promise<void> => {
    if (cancelled === undefined || cancelledFinished) return
    const facts = await scene.entryRecordFacts(cancelled)
    if (!facts.exited && !signalAttempted) {
      // Exactly one owned SIGTERM attempt. If the RPC was already attempted,
      // join the existing close instead of dispatching a second signal.
      signalAttempted = true
      await scene.signalEntry(cancelled, 'SIGTERM')
    }
    await scene.finishEntry(cancelled)
    cancelledFinished = true
    targetTerminalProven = true
  }

  try {
    const host = await scene.startHost()
    const hostFiles = readScopeFiles(scene.installation.dshHome, scene.scope.scopeId)
    const hostPid = host.ready.localHost.hostPid
    const hostInstanceId = host.ready.localHost.instanceId
    const hostRootFiberUid = host.ready.rootFiberUid
    const sessionsBefore = await scene.sessionIds()
    await assertAuthenticatedHost(scene, host)

    // A real, independent surface peer: mounted on the same authenticated Host
    // and left alive for the whole cancellation. Its draft is the observable
    // proof the peer's editor still works after the cancelled Client is gone.
    const peerCwd = join(scene.workDir, 'auth-cancel-peer-workspace')
    const peerHome = join(scene.workDir, 'auth-cancel-peer-home')
    mkdirSync(peerCwd, { recursive: true, mode: 0o700 })
    mkdirSync(peerHome, { recursive: true, mode: 0o700 })
    peer = await scene.startClient({ label: 'auth-cancel-peer', cwd: peerCwd, home: peerHome })
    expect(peer.ready.transport).toBe('connected')
    expect(peer.ready.surfaceMounted).toBe(true)
    expect(peer.ready.hostPid).toBe(hostPid)
    expect(peer.ready.instanceId).toBe(hostInstanceId)
    const draft = `auth-cancel-draft-${randomUUID()}`
    await peer.type(draft)
    await waitForFrame(peer, draft, 'the authenticated peer draft')
    await peer.press('Ctrl+U')
    await waitForFrameGone(peer, draft, 'the authenticated peer draft clear')

    // The controlled loopback listener is the ONLY origin change: it holds one
    // real /connect transaction and never returns a Cookie, identity or
    // redirect. Everything else in the private registry/launch stays the real
    // Scene Host material.
    const syntheticToken = `synthetic-${randomUUID()}`
    const requests: Array<{ method: string; pathname: string; token: string | null; interactions: string | null; keys: string[] }> = []
    let requestSocket: Socket | undefined
    let requestArrivedAt: number | undefined
    let unexpected: Error | undefined
    let resolveFirstRequest: (() => void) | undefined
    const firstRequest = new Promise<void>(resolve => { resolveFirstRequest = resolve })
    listener = createHttpServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const keys = [...url.searchParams.keys()]
      const record = {
        method: request.method ?? '',
        pathname: url.pathname,
        token: url.searchParams.get('token'),
        interactions: url.searchParams.get('interactions'),
        keys,
      }
      requests.push(record)
      if (requests.length > 1) {
        unexpected ??= new Error(`the in-flight authentication sent ${String(requests.length)} requests instead of one`)
        request.resume()
        response.writeHead(409)
        response.end()
        resolveFirstRequest?.()
        return
      }
      const valid = record.method === 'GET'
        && record.pathname === '/connect'
        && record.token === syntheticToken
        && record.interactions === 'answer'
        && keys.length === 2
      if (!valid) {
        unexpected ??= new Error(`the in-flight authentication request is not the one expected /connect transaction: ${JSON.stringify({
          method: record.method,
          pathname: record.pathname,
          interactions: record.interactions,
          keys: record.keys,
          tokenMatches: record.token === syntheticToken,
        })}`)
        request.resume()
        response.writeHead(400)
        response.end()
        resolveFirstRequest?.()
        return
      }
      requestSocket = request.socket
      requestArrivedAt = performance.now()
      resolveFirstRequest?.()
      // Deliberately hold the response: no status line, headers or body.
    })
    listener.on('connection', socket => {
      listenerSockets.add(socket)
      socket.once('close', () => listenerSockets.delete(socket))
    })
    await new Promise<void>((resolve, reject) => {
      const current = listener
      if (current === undefined) {
        reject(new Error('the controlled listener disappeared before listen'))
        return
      }
      current.once('error', reject)
      current.listen(0, '127.0.0.1', () => resolve())
    })
    const address = listener.address()
    if (address === null || typeof address === 'string') throw new Error('the controlled listener has no loopback port')
    const listenerOrigin = `http://127.0.0.1:${String(address.port)}`

    privateSnapshot = {
      registryPath: hostFiles.registryPath,
      registry: savePrivateFile(hostFiles.registryPath),
      launchPath: hostFiles.launchPath,
      launch: savePrivateFile(hostFiles.launchPath),
    }
    const registry = JSON.parse(privateSnapshot.registry.bytes.toString('utf8')) as Record<string, any>
    const launch = JSON.parse(privateSnapshot.launch.bytes.toString('utf8')) as Record<string, any>
    writePrivateJson(hostFiles.registryPath, { ...registry, origin: listenerOrigin })
    writePrivateJson(hostFiles.launchPath, { ...launch, connectUrl: `${listenerOrigin}/connect?token=${syntheticToken}` })

    startAttempted = true
    const [target] = await scene.startQualificationClients({ mode: 'attach' })
    cancelled = target!
    const targetFacts = await scene.entryRecordFacts(cancelled)
    expect(targetFacts.exited, 'the registered cancellation target is already terminal').toBe(false)
    expect(targetFacts.pid, 'the registered cancellation target has no PID').toBeGreaterThan(0)
    expect(typeof targetFacts.birth, 'the registered cancellation target has no kernel birth').toBe('string')
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the in-flight authentication never reached the controlled listener')), 30_000)
      void firstRequest.then(() => {
        clearTimeout(timer)
        resolve()
      })
    })
    if (unexpected !== undefined) throw unexpected
    const arrivedAt = requestArrivedAt
    if (arrivedAt === undefined || requestSocket === undefined) {
      throw new Error('the controlled listener did not record the real request arrival and socket')
    }
    const heldSocket = requestSocket
    expect(heldSocket.destroyed).toBe(false)

    // The decisive boundary is the real request already in flight, not a sleep
    // or a spawn timestamp. Read the final record snapshot first, then verify
    // the SAME sole pending socket and absence of premature records immediately
    // before the signal.
    const recordsAtSignal = await scene.entryRecords(cancelled)
    for (const recordName of ['host-authenticated', 'context-ready', 'ready', 'failure']) {
      expect(recordsAtSignal.some(record => record.m4a0 === recordName),
        `the cancelled Client reported ${recordName} while the request was still held`).toBe(false)
    }
    expect(unexpected).toBeUndefined()
    expect(requests).toHaveLength(1)
    expect(requestSocket).toBe(heldSocket)
    expect(heldSocket.destroyed).toBe(false)
    const signalAt = performance.now()
    signalAttempted = true
    await scene.signalEntry(cancelled, 'SIGTERM')
    const terminal = await scene.finishEntry(cancelled)
    const terminalAt = performance.now()
    cancelledFinished = true
    targetTerminalProven = true
    // Conservative same-Worker upper bounds on the real close, not exact OS
    // exit timestamps.
    expect(terminalAt - arrivedAt, 'the cancelled Client did not close within 5s of the real request arrival').toBeGreaterThanOrEqual(0)
    expect(terminalAt - arrivedAt, 'the cancelled Client did not close within 5s of the real request arrival').toBeLessThan(5_000)
    expect(terminalAt - signalAt, 'the cancelled Client did not close within 5s of the real SIGTERM').toBeGreaterThanOrEqual(0)
    expect(terminalAt - signalAt, 'the cancelled Client did not close within 5s of the real SIGTERM').toBeLessThan(5_000)
    expect(terminal.exit).toEqual({ code: 0, signal: null })
    expect(terminal.outcome).toBe('signal')

    const recordsAfter = await scene.entryRecords(cancelled)
    for (const recordName of ['host-authenticated', 'context-ready', 'ready', 'failure', 'cleanup-failure']) {
      expect(recordsAfter.some(record => record.m4a0 === recordName),
        `the cancelled Client reported ${recordName} after its terminal`).toBe(false)
    }
    expect(requests, 'the cancellation listener received more than one request').toHaveLength(1)
    const signals = recordsAfter.filter(record => record.m4a0 === 'signal' && record.signal === 'SIGTERM')
    expect(signals, 'exactly one real SIGTERM record').toHaveLength(1)
    const shutdown = recordsAfter.filter(record => record.m4a0 === 'shutdown-stage' && record.phase === 'cleanup-complete')
    expect(shutdown, 'exactly one shutdown-stage cleanup-complete record').toHaveLength(1)
    expect(shutdown[0]?.failure).toBe(false)
    expect(shutdown[0]?.errors).toBe(0)

    // The Client's abort closes the real in-flight socket; the test must not be
    // the one that ends it.
    await waitFor(async () => heldSocket.destroyed, 'the held authentication connection to close after the Client exit', 10_000)

    // Restore the private files only after the Client's real terminal, then
    // release the listener. The SAME Host must still authenticate with its own
    // original material.
    restorePrivate()
    await closeListener()
    await assertAuthenticatedHost(scene, host)

    const peerState = await peer.state()
    expect(peerState.exited).toBe(false)
    expect(peerState.businessPids).toContain(peer.ready.businessPid)
    expect(peerState.businessStates.every(state => state.state === 'alive')).toBe(true)
    const peerFrame = await peer.text()
    expect(peerFrame.length).toBeGreaterThan(0)

    // A post-cancel Host-backed peer operation, not just a live process or the
    // last painted frame: the Session Workspace asks the authenticated Host for
    // its Session roster before the test opens and closes it.
    await peer.type('/sessions')
    await peer.press('Enter')
    await waitForFrame(peer, 'Sessions ·', 'the peer Host Session Workspace', 30_000)
    await waitForFrameGone(peer, 'Loading sessions…', 'the peer Host Session listing', 30_000)
    await peer.press('Escape')
    await waitForFrameGone(peer, 'Sessions ·', 'the peer Host Session Workspace close', 30_000)

    // A fresh qualification Client must authenticate the same Host after the
    // cancelled entry released its qualification seat.
    const [fresh] = await scene.startQualificationClients({ mode: 'attach' })
    const freshReady = await scene.waitEntryRecord(fresh!, { m4a0: 'ready' })
    expect(freshReady.transport).toBe('connected')
    expect(freshReady.host.hostPid).toBe(hostPid)
    expect(freshReady.host.instanceId).toBe(hostInstanceId)
    const freshExit = await scene.finishEntry(fresh!)
    expect(freshExit.exit).toEqual({ code: 0, signal: null })

    const statusAfter = await scene.hostStatus(host)
    expect(statusAfter.localHost.hostPid).toBe(hostPid)
    expect(statusAfter.localHost.instanceId).toBe(hostInstanceId)
    expect(statusAfter.rootFiberUid).toBe(hostRootFiberUid)
    expect(statusAfter.services.piTuiHostReady).toBe(true)
    expect(await scene.sessionIds()).toEqual(sessionsBefore)

    await peer.exitGracefully()
    await scene.stopHost(host)
    await scene.assertEntrySeatsFree()
  } catch (error) {
    testError = error
    throw error
  } finally {
    const cleanupErrors: Error[] = []
    try {
      await settleCancelledClient()
    } catch (error) {
      cleanupErrors.push(asError(error))
    }
    if (!startAttempted || targetTerminalProven) {
      try {
        restorePrivate()
      } catch (error) {
        cleanupErrors.push(asError(error))
      }
    } else if (privateSnapshot !== undefined) {
      cleanupErrors.push(new Error(
        'the private discovery files were left mutated because the started Client terminal was not proven'))
    }
    if (peer !== undefined) {
      try {
        await peer.exitGracefully()
      } catch (error) {
        cleanupErrors.push(asError(error))
      }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      cleanupErrors.push(asError(cleanupError))
    }
    // The listener is closed only after the target Client is terminal or the
    // existing Scene compensation has ended it; it is never the thing that
    // fabricates the cancellation.
    try {
      await closeListener()
    } catch (error) {
      cleanupErrors.push(asError(error))
    }
    if (cleanupErrors.length > 0) {
      if (testError !== undefined) {
        throw new AggregateError([testError, ...cleanupErrors],
          'the in-flight authentication cancellation test failed and its Scene cleanup also failed')
      }
      throw new AggregateError(cleanupErrors,
        'the in-flight authentication cancellation test passed but its Scene cleanup failed')
    }
  }
})
