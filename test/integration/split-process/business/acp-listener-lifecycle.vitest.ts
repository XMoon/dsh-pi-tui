/**
 * Split-process business anchor: the Host-owned ACP listener lifecycle.
 *
 * Every fact comes from the real packed Host and its real endpoint: the
 * listener binds before Ready only when the persisted preference is On, a stop
 * admitted in that window publishes no registry, real peers share independent
 * request ids, capacity is enforced without touching siblings, and the one
 * accepted bound generation retires its endpoint on normal stop.
 */

import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type HostAttemptHandle,
  type QualificationClientHandle,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { AcpRawPeer } from '../../../support/split-acp-client.ts'

async function waitForGone(path: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (!existsSync(path)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: path is still present: ${path}`)
    }
    await sleep(50)
  }
}

async function waitForPresent(path: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (existsSync(path)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: path never appeared: ${path}`)
    }
    await sleep(50)
  }
}

function expectPrivateSocket(endpoint: string, scopeDir: string): void {
  const socketInfo = lstatSync(endpoint)
  expect(socketInfo.isSocket(), `${endpoint} must be a socket`).toBe(true)
  expect(socketInfo.uid, `${endpoint} must be owned by the current uid`).toBe(process.getuid?.())
  expect(socketInfo.mode & 0o777, `${endpoint} must be 0600`).toBe(0o600)
  const scopeInfo = lstatSync(scopeDir)
  if (process.platform === 'linux') {
    expect(scopeInfo.mode & 0o777, `${scopeDir} must be 0700`).toBe(0o700)
  }
}

async function openBoundRawPeer(scene: SplitProcessScene, attempt: HostAttemptHandle): Promise<AcpRawPeer> {
  const peer = new AcpRawPeer(await scene.openAcpRaw(attempt))
  const initialized = await peer.initialize()
  expect(initialized.result?.protocolVersion, 'initialize must answer protocolVersion 1').toBe(1)
  expect(initialized.result?.agentInfo?.name, 'agentInfo.name').toBe('dsh-pi-tui')
  expect(initialized.result?.agentInfo?.version, 'agentInfo.version is the installed bundle version').toBe(scene.scope.bundleVersion)
  return peer
}

async function disposeScene(scene: SplitProcessScene, primary: unknown, label: string): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], `${label}: test failure and Scene cleanup failure`)
    }
    throw cleanupError
  }
}

test('the pre-Ready ACP listener admits real peers, enforces capacity and retires on an admitted stop', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  let prepPeer: QualificationClientHandle | undefined
  try {
    // ── The persisted next-start preference is the ONLY reason a cold Host
    // binds before Ready. Prove the default Off, write On through the real
    // authenticated Peer/Settings route, and stop that preparatory Host. ─────
    const prepHost: SplitProcessHostHandle = await scene.startHost()
    prepPeer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    const defaultPreference = await scene.acpAutoStart(prepPeer)
    expect(defaultPreference.ok, 'the default preference read succeeded').toBe(true)
    expect(defaultPreference.autoStart, 'the default next-start preference is Off').toBe(false)
    expect(defaultPreference.userOverridden, 'the default preference is not a USER override').toBe(false)
    const savedPreference = await scene.acpAutoStart(prepPeer, true)
    expect(savedPreference.ok, 'the On write read back through the official Settings wire').toBe(true)
    expect(savedPreference.autoStart).toBe(true)
    expect(savedPreference.userOverridden).toBe(true)
    expect(savedPreference.readBack).toBe(true)
    await scene.finishEntry(prepPeer)
    prepPeer = undefined
    await scene.stopHost(prepHost)

    const endpointPath = process.platform === 'darwin'
      ? join('/private/tmp', `dpt-${String(process.getuid?.())}-${scene.scope.scopeId.slice(0, 40)}`, 'acp.sock')
      : join(scene.scopeDir, 'acp.sock')
    const registryPath = join(scene.scopeDir, 'instance.json')
    expect(existsSync(endpointPath), 'a default-Off Host must have bound no endpoint').toBe(false)

    // ── A stop admitted while the listener is bound but before the registry
    // commits must never publish Ready and must retire the socket. ──────────
    const [stopAttempt] = await scene.startHostAttempts({ mode: 'acp-bound', signal: 'SIGTERM' })
    expect(stopAttempt, 'the bound attempt exists').toBeDefined()
    await scene.waitEntryRecord(stopAttempt!, { m4a0: 'qualification', op: 'acp-bound-barrier' }, 240_000)
    await waitForPresent(endpointPath, 'the pre-Ready listener endpoint')
    expectPrivateSocket(endpointPath, scene.scopeDir)
    expect(existsSync(registryPath), 'the pre-Ready listener must not publish the registry').toBe(false)

    const preReadyPeer = await openBoundRawPeer(scene, stopAttempt!)
    await preReadyPeer.close()

    await scene.signalEntry(stopAttempt!, 'SIGTERM')
    await scene.waitEntryRecord(stopAttempt!, { m4a0: 'stop-requested' }, 60_000)
    scene.releaseBarrier(stopAttempt!, 'bound')
    const stopped = await scene.finishEntry(stopAttempt!)
    expect(stopped.exit, 'the admitted pre-Ready stop exits 0').toEqual({ code: 0, signal: null })
    expect(stopped.readyEmitted, 'the admitted pre-Ready stop never emits Ready').toBe(false)
    expect(existsSync(registryPath), 'the admitted pre-Ready stop publishes no registry').toBe(false)
    await waitForGone(endpointPath, 'the pre-Ready listener endpoint after stop')

    // ── The same profile's next cold Host binds before Ready again. Four real
    // connections are admitted independently; the fifth gets the exact
    // capacity refusal; retiring one lets a fresh legal handshake succeed. ───
    const [boundAttempt] = await scene.startHostAttempts({ mode: 'acp-bound' })
    expect(boundAttempt, 'the bound ready attempt exists').toBeDefined()
    await scene.waitEntryRecord(boundAttempt!, { m4a0: 'qualification', op: 'acp-bound-barrier' }, 240_000)
    await waitForPresent(endpointPath, 'the bound listener endpoint')
    expectPrivateSocket(endpointPath, scene.scopeDir)
    expect(existsSync(registryPath), 'the bound listener must not publish Ready before the barrier releases').toBe(false)

    const peers: AcpRawPeer[] = []
    for (let index = 0; index < 4; index += 1) {
      peers.push(await openBoundRawPeer(scene, boundAttempt!))
    }
    const fifth = new AcpRawPeer(await scene.openAcpRaw(boundAttempt!))
    const capacity = await fifth.nextMessage(30_000)
    expect(capacity.id, 'the capacity refusal carries a null id').toBeNull()
    expect(capacity.error?.code, 'the capacity refusal uses -32041').toBe(-32041)
    expect(capacity.error?.data?.code, 'the capacity refusal names the fixed code').toBe('LOCAL_ACP_CAPACITY_EXCEEDED')
    await fifth.close()

    // Retire one real connection and prove a fresh legal handshake succeeds.
    await peers[0]!.close()
    let replacement: AcpRawPeer | undefined
    const replacementDeadline = Date.now() + 30_000
    for (;;) {
      const candidate = new AcpRawPeer(await scene.openAcpRaw(boundAttempt!))
      let message: Record<string, any>
      try {
        message = await candidate.initialize()
      } catch (error) {
        // The listener may write the capacity refusal and close before the
        // initialize write settles; that EPIPE is the same admission race.
        await candidate.close()
        if (Date.now() >= replacementDeadline) throw error
        await sleep(50)
        continue
      }
      if (message.error?.data?.code === 'LOCAL_ACP_CAPACITY_EXCEEDED') {
        await candidate.close()
        if (Date.now() >= replacementDeadline) {
          throw new Error('the retired connection never freed a real ACP slot')
        }
        await sleep(50)
        continue
      }
      expect(message.result?.protocolVersion, 'the replacement handshake answers v1').toBe(1)
      replacement = candidate
      break
    }
    const listed = await replacement.request('session/list', {})
    expect(Array.isArray(listed.result?.sessions), 'the replacement connection serves a sibling roundtrip').toBe(true)
    await replacement.close()
    for (const peer of peers.slice(1)) await peer.close()

    scene.releaseBarrier(boundAttempt!, 'bound')
    await scene.waitEntryRecord(boundAttempt!, { m4a0: 'ready' }, 240_000)
    const readyHost = await scene.acceptHostWinner(boundAttempt!)
    expect(readyHost.ready.localHost?.scopeId, 'the accepted Ready registry names the bound scope').toBe(scene.scope.scopeId)
    expect(existsSync(registryPath), 'the accepted bound Host publishes its registry').toBe(true)
    expectPrivateSocket(endpointPath, scene.scopeDir)
    await scene.stopHost(readyHost)
    await waitForGone(endpointPath, 'the endpoint after normal stop')
    expect(existsSync(registryPath), 'normal stop removes the registry').toBe(false)
    await scene.assertEntrySeatsFree()
  } catch (error) {
    testError = error
    throw error
  } finally {
    if (prepPeer !== undefined) {
      try { await scene.finishEntry(prepPeer) } catch { /* the Supervisor backstop owns the refuse path */ }
    }
    await disposeScene(scene, testError, 'ACP listener lifecycle')
  }
})
