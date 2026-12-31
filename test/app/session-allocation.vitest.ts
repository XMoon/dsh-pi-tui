/**
 * RBS daemon blank allocation: real Host + real generated private wire
 * occupancy evidence.
 *
 * The Host fixture is the real rc.2 composition (official Session controller,
 * workspace registry, gateway, built-in Host Runtime with the private
 * contribution). Each simulated Daemon TUI window is a real official Client
 * context over the in-process carrier with its OWN real kernel process identity
 * (a test-owned helper process). That is the production occupancy key: two
 * independent windows are two real OS processes, so the Host's kernel
 * liveness/reclaim path runs for real — no fake allocator and no fake kernel.
 *
 * What this suite pins:
 *
 * - A1: two overlapping automatic allocations over one blank reuse it for the
 *   first window only; the second (whose raw proof predates the claim) creates
 *   a DIFFERENT actual Session, and both actual references open.
 * - A2/A4: an explicit share does not become an automatic candidate for any
 *   window; an unclaimed blank is still reused.
 * - A5: real process death is the lazy reclaim path; a live window's claim is
 *   never reclaimed.
 * - Refusals: a foreign/gone kernel identity is refused, and the real wire
 *   protocol refuses a stale revision, an unacquired keep token and an
 *   unprovable handoff parent without creating anything.
 *
 * @module @xmoon76/dsh-pi-tui/app/session-allocation.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  classifyAllocationRecord,
  isTerminalKernelObservation,
  type SessionAllocationRecord,
} from '../../src/app/host/features/session-allocation.ts'
import { createSessionAllocationClient } from '../../src/app/remote/session-allocation.ts'
import type { MainSurfaceReference } from '../../src/runtime/remote/session-reference.ts'
import { RemoteSessionLifecycle } from '../../src/runtime/remote/session-lifecycle-remote.ts'
import { readKernelProcess, sameKernelProcess, type KernelObservation, type KernelProcessIdentity } from '../../src/runtime/native-process/identity.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteApplicationHostFixture, waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

interface HelperProcess {
  readonly child: ChildProcess
  readonly identity: KernelProcessIdentity
}

/** One real, owned helper process whose kernel identity stands in for one
 *  Daemon TUI Client process (the production occupancy key). */
async function startHelper(life: TestLifecycle): Promise<HelperProcess> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const pid = child.pid
  if (pid === undefined) throw new Error('the helper process did not start')
  life.defer(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGKILL')
    await once(child, 'exit')
  })
  await waitFor('the helper process is alive', () => readKernelProcess(pid).kind === 'alive', 10_000)
  const observation = readKernelProcess(pid)
  if (observation.kind !== 'alive') throw new Error('the helper process identity is unavailable')
  return { child, identity: observation.identity }
}

interface ParentChildHelpers {
  readonly parent: ChildProcess
  readonly parentIdentity: KernelProcessIdentity
  readonly childPid: number
  readonly childIdentity: KernelProcessIdentity
  parentAlive(): boolean
  childAlive(): boolean
  killParent(): Promise<void>
  killChild(): Promise<void>
}

/** One real parent process that owns a real child. The cleanup is registered
 *  immediately after spawn, validates the captured child birth before any
 *  signal, and only treats gone/different/proven-terminal as quiescent; an
 *  unknown state is reported, never mistaken for exit. */
async function startParentChildHelpers(life: TestLifecycle, label: string): Promise<ParentChildHelpers> {
  const parentScript = [
    "const { spawn } = require('node:child_process')",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    'process.stdout.write(JSON.stringify({ child: child.pid }) + "\\n")',
    "process.stdin.on('data', () => {",
    "  if (child.exitCode !== null || child.signalCode !== null) { process.exit(0) }",
    "  try { child.kill('SIGKILL') } catch {}",
    "  child.once('exit', () => process.exit(0))",
    '})',
    'setInterval(() => {}, 1000)',
  ].join(';')
  const parent = spawn(process.execPath, ['-e', parentScript], { stdio: ['pipe', 'pipe', 'ignore'] })
  const parentPid = parent.pid
  if (parentPid === undefined) throw new Error(`${label}: the parent helper did not start`)
  let childPid: number | undefined
  let childIdentity: KernelProcessIdentity | undefined
  life.defer(async () => {
    const parentWasAlive = parent.exitCode === null && parent.signalCode === null
    let parentStoppedGracefully = false
    if (parentWasAlive) {
      try { parent.stdin?.write('stop\n') } catch { /* pipe already closed */ }
      try {
        await waitFor(`${label}: helper parent exits`, () =>
          parent.exitCode !== null || parent.signalCode !== null, 5_000)
        parentStoppedGracefully = parent.exitCode === 0 && parent.signalCode === null
      } catch {
        parent.kill('SIGKILL')
        await once(parent, 'exit').catch(() => undefined)
      }
    }
    if (childPid === undefined || childIdentity === undefined) {
      // A graceful parent stop is the parent's own child-termination evidence.
      // A forced parent kill can orphan the child; without a captured birth we
      // cannot prove quiescence and must report a cleanup failure.
      if (parentWasAlive && parentStoppedGracefully) return
      throw new Error(`${label}: the child identity was not captured and the parent did not stop gracefully`)
    }
    const first = readKernelProcess(childPid)
    const classification = sameKernelProcess(childIdentity, first)
    if (classification === 'same' && !isTerminalKernelObservation(first)) {
      process.kill(childPid, 'SIGKILL')
    } else if (classification === 'unknown') {
      throw new Error(`${label}: helper child terminal state is unknown during cleanup`)
    }
    await waitFor(`${label}: helper child is terminal`, () => {
      const now = readKernelProcess(childPid!)
      const current = sameKernelProcess(childIdentity!, now)
      return current === 'gone' || current === 'different'
        || (current === 'same' && isTerminalKernelObservation(now))
    }, 5_000)
  })
  childPid = await new Promise<number>((resolve, reject) => {
    let buffered = ''
    // Bounded helper-handshake deadline; not a synchronization sleep.
    const timer = setTimeout(() => reject(new Error(`${label}: the parent helper printed no child pid`)), 10_000)
    parent.stdout!.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8')
      const newline = buffered.indexOf('\n')
      if (newline < 0) return
      clearTimeout(timer)
      const line = JSON.parse(buffered.slice(0, newline)) as { readonly child?: unknown }
      if (Number.isInteger(line.child) && Number(line.child) > 0) resolve(Number(line.child))
      else reject(new Error(`${label}: the parent helper printed no usable child pid`))
    })
    parent.once('exit', () => { clearTimeout(timer); reject(new Error(`${label}: the parent helper exited before printing its child pid`)) })
  })
  await waitFor(`${label}: parent and child are alive`, () =>
    readKernelProcess(parentPid).kind === 'alive' && readKernelProcess(childPid!).kind === 'alive', 10_000)
  const parentObservation = readKernelProcess(parentPid)
  const childObservation = readKernelProcess(childPid)
  if (parentObservation.kind !== 'alive' || childObservation.kind !== 'alive') {
    throw new Error(`${label}: the helper parent/child identity is unavailable`)
  }
  childIdentity = childObservation.identity
  const parentIdentity = parentObservation.identity
  const childIdentityValue = childObservation.identity
  const childPidValue = childPid
  const parentAlive = (): boolean => parent.exitCode === null && parent.signalCode === null
  const childAlive = (): boolean => {
    const observed = readKernelProcess(childPidValue)
    return sameKernelProcess(childIdentityValue, observed) === 'same' && !isTerminalKernelObservation(observed)
  }
  return {
    parent,
    parentIdentity,
    childPid: childPidValue,
    childIdentity: childIdentityValue,
    parentAlive,
    childAlive,
    async killParent() {
      if (!parentAlive()) return
      parent.kill('SIGKILL')
      await once(parent, 'exit').catch(() => undefined)
    },
    async killChild() {
      const observed = readKernelProcess(childPidValue)
      if (sameKernelProcess(childIdentityValue, observed) !== 'same' || isTerminalKernelObservation(observed)) {
        throw new Error(`${label}: the helper child is not the captured live birth`)
      }
      process.kill(childPidValue, 'SIGKILL')
      await waitFor(`${label}: helper child is terminal`, () => {
        const now = readKernelProcess(childPidValue)
        const current = sameKernelProcess(childIdentityValue, now)
        return current === 'gone' || current === 'different'
          || (current === 'same' && isTerminalKernelObservation(now))
      }, 5_000)
    },
  }
}

/** The same pid with a birth field that cannot match the live process. Linux
 *  start ticks are coarse enough that two fast helpers can share them, so the
 *  refusal test must corrupt the claimed birth rather than borrow another
 *  live process's fields. */
function corruptedBirth(identity: KernelProcessIdentity): KernelProcessIdentity {
  if (identity.platform === 'linux') return { ...identity, startTicks: '18446744073709551615' }
  if (identity.platform === 'darwin') return { ...identity, startSec: identity.startSec + 1 }
  const filetime = BigInt(identity.creationFiletime)
  return { ...identity, creationFiletime: (filetime > 0n ? filetime - 1n : filetime + 1n).toString() }
}

/** The same real birth with a CLAIMED foreign parent (the wire fields the Host
 *  must never trust for the handoff relationship). */
function claimedParentIdentity(
  identity: KernelProcessIdentity,
  parent: KernelProcessIdentity,
): KernelProcessIdentity {
  if (identity.platform === 'linux') return { ...identity, ppid: parent.pid }
  if (identity.platform === 'darwin' && parent.platform === 'darwin') {
    return { ...identity, ppid: parent.pid, parentUniqueId: parent.uniqueId }
  }
  return identity
}

interface Window {
  readonly client: Awaited<ReturnType<typeof createRemoteClientRuntime>>
  readonly lifecycle: RemoteSessionLifecycle
  readonly allocation: ReturnType<typeof createSessionAllocationClient>
}

async function mountWindow(
  life: TestLifecycle,
  carrier: Parameters<typeof createRemoteClientRuntime>[0]['carrier'],
  identity: KernelProcessIdentity,
): Promise<Window> {
  const client = await createRemoteClientRuntime({ carrier })
  life.defer(() => client.dispose())
  const allocation = createSessionAllocationClient({
    remote: client.remote.piTuiSessionAllocation,
    generation: client.connection.generation,
    identity,
  })
  life.defer(() => allocation.dispose())
  const lifecycle = new RemoteSessionLifecycle(
    client.sessions,
    client.connection.generation,
    client.remote.workspace,
    client.remote.session,
    allocation,
    () => 'current',
  )
  return { client, lifecycle, allocation }
}

type Carrier = Parameters<typeof createRemoteClientRuntime>[0]['carrier']

/** A test-local transport gate around the real in-process carrier. While
 *  blocked, the holder's reconnect requests are not forwarded; this keeps the
 *  holder's generation absent at the actual Host allocation admission, not
 *  merely at the Client call. No production carrier or Host hook is involved. */
function blockableCarrier(base: Carrier): {
  readonly carrier: Carrier
  block(): void
  release(): void
} {
  let blocked = false
  const waiters = new Set<() => void>()
  const wait = (): Promise<void> => new Promise(resolve => {
    if (!blocked) {
      resolve()
      return
    }
    waiters.add(resolve)
  })
  const carrier = {
    ...base,
    async fetch(...args: Parameters<Carrier['fetch']>): Promise<Awaited<ReturnType<Carrier['fetch']>>> {
      await wait()
      return await base.fetch(...args)
    },
    openStream(...args: Parameters<Carrier['openStream']>): ReturnType<Carrier['openStream']> {
      return (async function* () {
        await wait()
        yield* base.openStream(...args)
      })() as ReturnType<Carrier['openStream']>
    },
  } as Carrier
  return {
    carrier,
    block(): void { blocked = true },
    release(): void {
      blocked = false
      for (const resolve of [...waiters]) {
        waiters.delete(resolve)
        resolve()
      }
    },
  }
}

async function seedWorkspace(
  host: Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>,
): Promise<string> {
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    create(path: string): Promise<{ readonly id: unknown }>
  }
  return String((await registry.create(host.anchorDir)).id)
}

async function seedBlank(
  host: Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>,
  workspaceId: string,
  sessionId: string,
): Promise<void> {
  await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke-model' } as never, { cwd: host.anchorDir })
  const workspaces = host.ctx.get('workspaceRegistry') as unknown as {
    list(): readonly { readonly id?: unknown; attachSession(id: unknown): Promise<void> }[]
  }
  const workspace = workspaces.list().find(item => String(item.id) === workspaceId)
  if (workspace === undefined) throw new Error('the seeded Host Workspace disappeared')
  await workspace.attachSession(SessionId(sessionId))
}

/** The raw official list row is blank before any turn. */
async function assertBlankListed(window: Window, sessionId: string): Promise<void> {
  const rows = await window.client.remote.session.list({}, new AbortController().signal)
  if (!rows.ok) throw new Error('the official raw Session list is unavailable')
  const row = rows.value.items.find(item => String(item.sessionId) === sessionId)
  assert.ok(row !== undefined, `the seeded Session "${sessionId}" is listed`)
  assert.equal(row.blank, true, `the seeded Session "${sessionId}" is an official blank`)
}

/** Hold ONE official Host create at the exact allocator→controller boundary. */
function holdFirstHostCreate(
  host: Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>,
  life: TestLifecycle,
): {
  readonly entered: Promise<void>
  readonly release: () => void
  readonly requests: unknown[]
} {
  const controller = host.ctx.get('sessionController') as unknown as {
    create(request: unknown): Promise<{ readonly sessionId: string }>
  }
  const original = controller.create
  const requests: unknown[] = []
  let releaseEntered!: () => void
  const entered = new Promise<void>(resolve => { releaseEntered = resolve })
  let releaseGate!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  let armed = true
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    releaseGate()
  }
  // Own the gate before any wait/assertion: a failed test must release the
  // Host allocator FIFO so its disposal can settle. LIFO puts this before the
  // Host runtime disposal registered earlier.
  life.defer(release)
  controller.create = async function heldCreate(this: unknown, request: unknown) {
    requests.push(request)
    if (armed) {
      armed = false
      releaseEntered()
      await gate
    }
    return await original.call(this, request)
  }
  return { entered, release, requests }
}

test('two overlapping automatic allocations reuse one blank for the first window only', { timeout: 60000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'rbs-daemon-allocate-preset')
  // Witness B's real wire request arriving while A's official create is held.
  // Installed BEFORE the Host connection service is composed: the in-process
  // carrier captures its shared fetch handler at that moment.
  let allocateRequests = 0
  let secondArrived!: () => void
  const bArrived = new Promise<void>(resolve => { secondArrived = resolve })
  const originalHandler = HostConnectionService.prototype.createSharedFetchHandler
  HostConnectionService.prototype.createSharedFetchHandler = function patched(this: unknown, channel: '/api') {
    const shared = originalHandler.call(this as never, channel)
    return {
      ...shared,
      async fetch(request: Request, peer: never): Promise<Response> {
        if (new URL(request.url).pathname.endsWith('/piTuiSessionAllocation/allocate')) {
          allocateRequests += 1
          if (allocateRequests === 2) secondArrived()
        }
        return await shared.fetch(request, peer)
      },
    }
  }
  life.defer(() => { HostConnectionService.prototype.createSharedFetchHandler = originalHandler })

  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const workspaceId = await seedWorkspace(host)
  const blankId = 'session-rbs-overlap-blank'
  await seedBlank(host, workspaceId, blankId)

  const helperA = await startHelper(life)
  const helperB = await startHelper(life)
  const windowA = await mountWindow(life, hostRuntime.carrier, helperA.identity)
  const windowB = await mountWindow(life, hostRuntime.carrier, helperB.identity)
  await assertBlankListed(windowA, blankId)

  // Both windows capture the SAME raw proof (the blank is unclaimed for both).
  const captureA = windowA.lifecycle.captureWorkspaceNewConversation()
  const captureB = windowB.lifecycle.captureWorkspaceNewConversation()
  assert.ok(captureA !== undefined && captureB !== undefined)
  assert.equal((await windowA.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, captureA)).workspaceId, workspaceId)
  assert.equal((await windowB.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, captureB)).workspaceId, workspaceId)

  const held = holdFirstHostCreate(host, life)

  const createA = windowA.lifecycle.create({ workspaceId, capture: captureA })
  await held.entered
  const createB = windowB.lifecycle.create({ workspaceId, capture: captureB })
  await bArrived
  // A's official create is provably still held when B's request reached the
  // Host; the deterministic overlap is real, not Promise.all luck.
  let aSettled = false
  void createA.then(() => { aSettled = true })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(aSettled, false, 'the first official create must still be unsettled when the second request arrives')
  held.release()
  const [resultA, resultB] = await Promise.all([createA, createB])
  assert.equal(resultA.outcome.kind, 'created', `window A create: ${resultA.ownership}/${resultA.outcome.kind}`)
  assert.equal(resultB.outcome.kind, 'created', `window B create: ${resultB.ownership}/${resultB.outcome.kind}`)
  if (resultA.outcome.kind !== 'created' || resultB.outcome.kind !== 'created') return
  const idA = resultA.outcome.handle.session.id
  const idB = resultB.outcome.handle.session.id
  assert.equal(idA, blankId, 'the first allocation reuses the eligible blank')
  assert.notEqual(idB, idA, 'the second allocation may not take the blank the first window claimed')
  assert.equal(held.requests.length, 2, 'exactly one official Host create per allocation')
  assert.deepEqual(held.requests[0], { workspaceId, sessionId: blankId })
  assert.deepEqual(held.requests[1], { workspaceId },
    'the second allocation skipped the claimed blank and created without a candidate')
  // The Host committed each actual identity to the CALLING process, not the
  // requested candidate: B's record never inherits A's blank claim.
  const allocationService = host.ctx.get('piTuiSessionAllocation') as unknown as {
    recordOf(pid: number): { readonly claims: ReadonlyMap<number, string> } | undefined
  }
  const claimsOf = (pid: number): string[] => [...(allocationService.recordOf(pid)?.claims.values() ?? [])]
  assert.deepEqual(claimsOf(helperA.identity.pid), [idA], 'window A claims only its actual Session')
  assert.deepEqual(claimsOf(helperB.identity.pid), [idB], 'window B claims only its own actual Session')

  // The lifecycle's returned refs ARE the actual retained main-surface
  // wrappers; use and release those exact wrappers instead of re-retaining.
  const refA = resultA.outcome.handle.client as unknown as MainSurfaceReference | undefined
  const refB = resultB.outcome.handle.client as unknown as MainSurfaceReference | undefined
  assert.ok(refA !== undefined && refB !== undefined, 'both creates return their exact retained refs')
  assert.equal(refA.sessionId, idA)
  assert.equal(refB.sessionId, idB)
  await Promise.all([refA.ready, refB.ready])
  assert.equal(refA.openState().openState, 'open', 'the first actual identity is a real openable ref')
  assert.equal(refB.openState().openState, 'open', 'the second actual identity is a real openable ref')
  refA.release()
  refB.release()
})

test('a candidate that started a Turn after the proof is declined for a fresh actual id and never claimed', { timeout: 60000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'rbs-daemon-raced-candidate-preset')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const workspaceId = await seedWorkspace(host)
  const candidateId = 'session-rbs-raced-candidate'
  await seedBlank(host, workspaceId, candidateId)

  const controller = host.ctx.get('sessionController') as unknown as {
    create(request: unknown): Promise<{ readonly sessionId: string }>
  }
  const requests: unknown[] = []
  const originalCreate = controller.create
  controller.create = async function recorded(this: unknown, request: unknown) {
    requests.push(request)
    return await originalCreate.call(this, request)
  }
  life.defer(() => { controller.create = originalCreate })

  const helper = await startHelper(life)
  const window = await mountWindow(life, hostRuntime.carrier, helper.identity)
  const capture = window.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await window.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, capture)
  // The candidate becomes nonblank AFTER the proof but before the Host create:
  // the official create must decline the named candidate and mint another id.
  const candidate = host.ctx.sessions.get(SessionId(candidateId)) as unknown as {
    append(type: string, data: unknown): void
  }
  candidate.append('turn/start', { turn: 1 })
  candidate.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const created = await window.lifecycle.create({ workspaceId, capture })
  assert.equal(created.outcome.kind, 'created', `raced candidate create: ${created.ownership}/${created.outcome.kind}`)
  if (created.outcome.kind !== 'created') return
  const actualId = created.outcome.handle.session.id
  assert.notEqual(actualId, candidateId, 'the started candidate must be declined for another actual Session')
  assert.equal(requests.length, 1, 'exactly one official create dispatch')
  assert.deepEqual(requests[0], { workspaceId, sessionId: candidateId },
    'the Host passed the original candidate to the official create (which declined it)')
  const allocationService = host.ctx.get('piTuiSessionAllocation') as unknown as {
    recordOf(pid: number): { readonly claims: ReadonlyMap<number, string> } | undefined
  }
  const claims = [...(allocationService.recordOf(helper.identity.pid)?.claims.values() ?? [])]
  assert.deepEqual(claims, [actualId], 'the actual claim is registered on the actual id only')
  assert.equal(claims.includes(candidateId), false, 'the declined candidate was never claimed')
  created.outcome.handle.client?.release()
})

test('a shared blank is never an automatic candidate for its own holder', { timeout: 60000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'rbs-daemon-share-preset')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const workspaceId = await seedWorkspace(host)
  const sharedId = 'session-rbs-explicit-share'
  await seedBlank(host, workspaceId, sharedId)

  const windowA = await mountWindow(life, hostRuntime.carrier, (await startHelper(life)).identity)
  const windowB = await mountWindow(life, hostRuntime.carrier, (await startHelper(life)).identity)

  // Two windows explicitly share one blank (the existing explicit-open contract).
  const openA = await windowA.lifecycle.open({ sessionId: sharedId })
  assert.equal(openA.outcome.kind, 'opened', `explicit share A: ${openA.ownership}/${openA.outcome.kind}`)
  const openB = await windowB.lifecycle.open({ sessionId: sharedId })
  assert.equal(openB.outcome.kind, 'opened', `explicit share B: ${openB.ownership}/${openB.outcome.kind}`)
  if (openA.outcome.kind !== 'opened' || openB.outcome.kind !== 'opened') return

  // The shared blank is the ONLY eligible candidate. A HOLDER's own automatic
  // New must not reuse it: B (another live main view) claims it, so the Host
  // skips it and asks the official create to mint a fresh identity.
  const capture = windowA.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await windowA.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, capture)
  const heldShareCreate = holdFirstHostCreate(host, life)
  const created = windowA.lifecycle.create({ workspaceId, capture })
  await heldShareCreate.entered
  heldShareCreate.release()
  const result = await created
  assert.equal(result.outcome.kind, 'created', `shared holder New: ${result.ownership}/${result.outcome.kind}`)
  if (result.outcome.kind !== 'created') return
  assert.notEqual(result.outcome.handle.session.id, sharedId, 'the explicitly shared blank is not automatically reused')
  assert.deepEqual(heldShareCreate.requests, [{ workspaceId }],
    'the Host skipped the only candidate (claimed by the other holder) and asked for a fresh Session')
  result.outcome.handle.client?.release()
  openA.outcome.handle.client?.release()
  openB.outcome.handle.client?.release()
})

test('real process termination lazily reclaims its blank; a live window claim is never reclaimed', { timeout: 60000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'rbs-daemon-reclaim-preset')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const workspaceId = await seedWorkspace(host)
  const blankId = 'session-rbs-reclaim-blank'
  await seedBlank(host, workspaceId, blankId)

  const holderHelper = await startHelper(life)
  const holder = await mountWindow(life, hostRuntime.carrier, holderHelper.identity)
  const held = await holder.lifecycle.open({ sessionId: blankId })
  assert.equal(held.outcome.kind, 'opened')

  // A second live window must NOT reuse the held blank.
  const contenderHelper = await startHelper(life)
  const contender = await mountWindow(life, hostRuntime.carrier, contenderHelper.identity)
  const capture1 = contender.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture1 !== undefined)
  await contender.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, capture1)
  const whileHeld = await contender.lifecycle.create({ workspaceId, capture: capture1 })
  assert.equal(whileHeld.outcome.kind, 'created')
  if (whileHeld.outcome.kind !== 'created') return
  assert.notEqual(whileHeld.outcome.handle.session.id, blankId, 'a live main-view claim keeps the blank occupied')
  // The contender's fresh Session is no longer an eligible blank: start one
  // real Turn so the reclaim assertion below can only reuse the held blank.
  const contenderSession = host.ctx.sessions.get(SessionId(whileHeld.outcome.handle.session.id)) as unknown as {
    append(type: string, data: unknown): void
  }
  contenderSession.append('turn/start', { turn: 1 })
  contenderSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  whileHeld.outcome.handle.client?.release()

  // Real OS termination is the reclaim proof: kill the holder process and wait
  // for its actual exit, then a new window reuses the same blank.
  holderHelper.child.kill('SIGKILL')
  await once(holderHelper.child, 'exit')
  await waitFor('the Host observes the dead holder identity', () => {
    const observation = readKernelProcess(holderHelper.identity.pid)
    return observation.kind === 'gone'
  }, 10_000)

  const nextHelper = await startHelper(life)
  const next = await mountWindow(life, hostRuntime.carrier, nextHelper.identity)
  const capture2 = next.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture2 !== undefined)
  await next.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, capture2)
  const reclaimed = await next.lifecycle.create({ workspaceId, capture: capture2 })
  assert.equal(reclaimed.outcome.kind, 'created')
  if (reclaimed.outcome.kind !== 'created') return
  assert.equal(reclaimed.outcome.handle.session.id, blankId, 'the dead window\'s blank is reusable again')
  reclaimed.outcome.handle.client?.release()
})

test('a same-Host reconnect keeps the live quiet claim; the blank is reusable only after the exact release', { timeout: 60000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'rbs-daemon-reconnect-preset')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const workspaceId = await seedWorkspace(host)
  const blankId = 'session-rbs-reconnect-blank'
  await seedBlank(host, workspaceId, blankId)

  const holderHelper = await startHelper(life)
  const contenderHelper = await startHelper(life)
  const holderTransport = blockableCarrier(hostRuntime.carrier)
  const holder = await mountWindow(life, holderTransport.carrier, holderHelper.identity)
  const contender = await mountWindow(life, hostRuntime.carrier, contenderHelper.identity)
  // The contender's proof predates the holder's claim, so it still lists X.
  const staleCapture = contender.lifecycle.captureWorkspaceNewConversation()
  assert.ok(staleCapture !== undefined)
  await contender.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, staleCapture)

  const open = await holder.lifecycle.open({ sessionId: blankId })
  assert.equal(open.outcome.kind, 'opened', `holder open: ${open.ownership}/${open.outcome.kind}`)
  if (open.outcome.kind !== 'opened') return
  const allocationService = host.ctx.get('piTuiSessionAllocation') as unknown as {
    recordOf(pid: number): { readonly claims: ReadonlyMap<number, string>; readonly highWaterRevision: number } | undefined
  }
  const holderClaims = (): string[] => [...(allocationService.recordOf(holderHelper.identity.pid)?.claims.values() ?? [])]
  const oldToken = [...(allocationService.recordOf(holderHelper.identity.pid)?.claims.entries() ?? [])]
    .find(([, sessionId]) => sessionId === blankId)?.[0]
  assert.ok(oldToken !== undefined, 'the holder has no exact Host token to preserve')

  // The holder's process stays alive; only its transport generation rolls
  // over. Block the test-local carrier so the reconnect cannot settle; the
  // contender's Host admission is then observed while the holder generation is
  // actually absent.
  const connection = holder.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const generationBefore = connection.generation.getSnapshot()?.id
  holderTransport.block()
  life.defer(() => { holderTransport.release() })
  connection.reconnect()
  await waitFor('the holder transport is absent', () => connection.generation.getSnapshot() === undefined, 5_000)
  const held = holdFirstHostCreate(host, life)
  const whileReconnecting = contender.lifecycle.create({ workspaceId, capture: staleCapture })
  await held.entered
  assert.equal(connection.generation.getSnapshot(), undefined,
    'the holder generation was absent at the actual Host allocation admission')
  assert.deepEqual(held.requests, [{ workspaceId }],
    'the Host skipped the holder-claimed candidate at admission')
  held.release()
  const whileReconnected = await whileReconnecting
  assert.equal(whileReconnected.outcome.kind, 'created')
  if (whileReconnected.outcome.kind !== 'created') return
  assert.notEqual(whileReconnected.outcome.handle.session.id, blankId,
    'a disconnected-but-live holder still owns the quiet blank')
  holderTransport.release()
  await waitFor('the holder reconnected on a new generation', () => {
    const id = connection.generation.getSnapshot()?.id
    return id !== undefined && id !== generationBefore
  }, 20_000)
  await waitFor('the reconnect cut settled at the Host', () =>
    (allocationService.recordOf(holderHelper.identity.pid)?.highWaterRevision ?? 0) > oldToken, 10_000)
  assert.equal(holderClaims().includes(blankId), true, 'the reconnect did not lose the held claim')
  assert.equal([...(allocationService.recordOf(holderHelper.identity.pid)?.claims.keys() ?? [])].includes(oldToken), true,
    'the recovered claim is the same exact Host token')

  // Make the contender's new Session nonblank so the held X is the only
  // eligible blank when the third window proves again.
  const contenderSession = host.ctx.sessions.get(SessionId(whileReconnected.outcome.handle.session.id)) as unknown as {
    append(type: string, data: unknown): void
  }
  contenderSession.append('turn/start', { turn: 1 })
  contenderSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  whileReconnected.outcome.handle.client?.release()

  open.outcome.handle.client?.release()
  await waitFor('the exact release revokes the quiet claim', () => !holderClaims().includes(blankId), 10_000)

  const third = await mountWindow(life, hostRuntime.carrier, (await startHelper(life)).identity)
  const freshCapture = third.lifecycle.captureWorkspaceNewConversation()
  assert.ok(freshCapture !== undefined)
  await third.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, freshCapture)
  const reused = await third.lifecycle.create({ workspaceId, capture: freshCapture })
  assert.equal(reused.outcome.kind, 'created')
  if (reused.outcome.kind !== 'created') return
  assert.equal(reused.outcome.handle.session.id, blankId, 'the exact released blank is reusable again')
  reused.outcome.handle.client?.release()
})

test('a held same-PID revision gap blocks a same-workspace competitor before the new reserve', { timeout: 60000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'rbs-daemon-revision-gap-preset')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const workspaceId = await seedWorkspace(host)
  const blankId = 'session-rbs-revision-gap-blank'
  await seedBlank(host, workspaceId, blankId)

  const holderHelper = await startHelper(life)
  const holder = await mountWindow(life, hostRuntime.carrier, holderHelper.identity)
  const competitor = await mountWindow(life, hostRuntime.carrier, (await startHelper(life)).identity)
  const staleCapture = competitor.lifecycle.captureWorkspaceNewConversation()
  assert.ok(staleCapture !== undefined)
  await competitor.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, staleCapture)

  const allocationService = host.ctx.get('piTuiSessionAllocation') as unknown as {
    recordOf(pid: number): { readonly claims: ReadonlyMap<number, string> } | undefined
  }
  const holderClaims = (): string[] => [...(allocationService.recordOf(holderHelper.identity.pid)?.claims.values() ?? [])]
  const first = await holder.lifecycle.open({ sessionId: blankId })
  assert.equal(first.outcome.kind, 'opened', `gap holder first open: ${first.ownership}/${first.outcome.kind}`)
  if (first.outcome.kind !== 'opened') return
  const oldToken = [...(allocationService.recordOf(holderHelper.identity.pid)?.claims.entries() ?? [])]
    .find(([, sessionId]) => sessionId === blankId)?.[0]
  assert.ok(oldToken !== undefined, 'the first open produced no exact Host token')
  holder.allocation.beginRevisionGap(blankId)
  // The old revision's exact wrapper releases normally. Its claim is held in
  // the gap state, and the new revision has NOT reserved yet. The first open's
  // reserve cut is the authoritative settled cut that put the old token in the
  // Host record; the gap release does not schedule a removal.
  first.outcome.handle.client?.release()
  assert.equal([...(allocationService.recordOf(holderHelper.identity.pid)?.claims.keys() ?? [])].includes(oldToken), true,
    'the authoritative Host record no longer holds the gap-held old token')

  const competitorCreate = await competitor.lifecycle.create({ workspaceId, capture: staleCapture })
  assert.equal(competitorCreate.outcome.kind, 'created')
  if (competitorCreate.outcome.kind !== 'created') return
  assert.notEqual(competitorCreate.outcome.handle.session.id, blankId,
    'the gap-held blank is not an automatic candidate for another same-workspace window')
  assert.equal(holderClaims().filter(value => value === blankId).length, 1,
    'the old released wrapper claim is still held before the new reserve')

  const second = await holder.lifecycle.open({ sessionId: blankId })
  assert.equal(second.outcome.kind, 'opened', `gap holder new reserve: ${second.ownership}/${second.outcome.kind}`)
  if (second.outcome.kind !== 'opened') return
  const tokensAfterReserve = [...(allocationService.recordOf(holderHelper.identity.pid)?.claims.entries() ?? [])]
    .filter(([, sessionId]) => sessionId === blankId)
  assert.equal(tokensAfterReserve.length, 2, 'the new reserve did not add a second exact token')
  const newToken = tokensAfterReserve.find(([token]) => token !== oldToken)?.[0]
  assert.ok(newToken !== undefined, 'the new reserve produced no new exact token')
  holder.allocation.endRevisionGap()
  await waitFor('the gap retirement removes only the old token', () => {
    const tokens = [...(allocationService.recordOf(holderHelper.identity.pid)?.claims.entries() ?? [])]
      .filter(([, sessionId]) => sessionId === blankId)
    return tokens.length === 1 && tokens[0]![0] === newToken
  }, 10_000)
  assert.equal(holder.allocation.hasBoundClaim(blankId), true, 'the new revision bound the surviving claim')
  second.outcome.handle.client?.release()
  competitorCreate.outcome.handle.client?.release()
})

// Client reexec handoff is not available on Windows.
test.skipIf(process.platform === 'win32')('a reexec handoff transfers the exact parent claim to the real kernel child only', { timeout: 60000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'rbs-daemon-handoff-preset')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const workspaceId = await seedWorkspace(host)
  const blankId = 'session-rbs-handoff-blank'
  await seedBlank(host, workspaceId, blankId)

  // A real parent process that spawns and keeps a real child: the Host derives
  // the handoff parent from these kernel facts, never from a wire field. The
  // helper registers owner cleanup immediately after spawn and validates the
  // captured child birth before any fallback signal.
  const helpers = await startParentChildHelpers(life, 'handoff')
  const parentPid = helpers.parent.pid!
  assert.equal((helpers.childIdentity as { readonly ppid: number }).ppid, parentPid,
    'the helper child really is the parent process child')

  // The parent window owns the blank explicitly, then holds its exact claim
  // across the simulated parent teardown (the reexec accepted-hook state).
  const parentWindow = await mountWindow(life, hostRuntime.carrier, helpers.parentIdentity)
  const parentOpen = await parentWindow.lifecycle.open({ sessionId: blankId })
  assert.equal(parentOpen.outcome.kind, 'opened', `parent explicit open: ${parentOpen.ownership}/${parentOpen.outcome.kind}`)
  if (parentOpen.outcome.kind !== 'opened') return
  assert.equal(parentWindow.allocation.holdForHandoff(blankId), true, 'the parent held no bound claim to hand off')
  parentOpen.outcome.handle.client?.release()

  const allocationService = host.ctx.get('piTuiSessionAllocation') as unknown as {
    recordOf(pid: number): { readonly claims: ReadonlyMap<number, string>; readonly handedOff: boolean } | undefined
  }
  const parentRecordBefore = allocationService.recordOf(helpers.parentIdentity.pid)
  assert.deepEqual([...(parentRecordBefore?.claims.values() ?? [])], [blankId],
    'the handoff hold kept the exact parent claim')

  // The REAL kernel child restores the same Session through the only transfer
  // path; the Host moves the claim in one commit and marks the parent handed off.
  const childWindow = await mountWindow(life, hostRuntime.carrier, helpers.childIdentity)
  const childOpen = await childWindow.lifecycle.open({ sessionId: blankId, handoffRestore: 'same-host-transfer' })
  assert.equal(childOpen.outcome.kind, 'opened', `child handoff open: ${childOpen.ownership}/${childOpen.outcome.kind}`)
  if (childOpen.outcome.kind !== 'opened') return
  const parentRecordAfter = allocationService.recordOf(helpers.parentIdentity.pid)
  const childRecordAfter = allocationService.recordOf(helpers.childIdentity.pid)
  assert.equal(parentRecordAfter?.handedOff, true, 'the parent record was not marked handed off')
  assert.equal([...(parentRecordAfter?.claims.values() ?? [])].includes(blankId), false,
    'the parent kept the transferred claim')
  assert.equal([...(childRecordAfter?.claims.values() ?? [])].includes(blankId), true,
    'the child never received the parent claim')

  // Parent death AFTER the transfer cannot revoke the child's own claim.
  await helpers.killParent()
  await waitFor('the transferred parent birth is gone', () => readKernelProcess(parentPid).kind === 'gone', 10_000)
  const afterParentDeath = allocationService.recordOf(helpers.childIdentity.pid)
  assert.equal([...(afterParentDeath?.claims.values() ?? [])].includes(blankId), true,
    'the child lost the transferred claim when its parent died')
  const outsider = await mountWindow(life, hostRuntime.carrier, (await startHelper(life)).identity)
  const outsiderCapture = outsider.lifecycle.captureWorkspaceNewConversation()
  assert.ok(outsiderCapture !== undefined)
  await outsider.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, outsiderCapture)
  const outsiderCreate = await outsider.lifecycle.create({ workspaceId, capture: outsiderCapture })
  assert.equal(outsiderCreate.outcome.kind, 'created')
  if (outsiderCreate.outcome.kind !== 'created') return
  assert.notEqual(outsiderCreate.outcome.handle.session.id, blankId,
    'the child still owns the blank after the parent dies')
  outsiderCreate.outcome.handle.client?.release()

  // A process that is not the real kernel child cannot take the same handoff.
  const foreign = await startHelper(life)
  const foreignWindow = await mountWindow(life, hostRuntime.carrier, foreign.identity)
  const foreignHandoff = await foreignWindow.lifecycle.open({ sessionId: blankId, handoffRestore: 'same-host-transfer' })
  assert.equal(foreignHandoff.outcome.kind, 'unavailable',
    'a non-child process must not be able to use the handoff transfer')

  // A spoofed claimed parent (valid real birth, foreign ppid copied from the
  // parent record) must not steal another window's claim: the Host derives the
  // parent from the fresh kernel observation.
  const spoofedWindow = await mountWindow(
    life,
    hostRuntime.carrier,
    claimedParentIdentity(foreign.identity, helpers.parentIdentity),
  )
  const spoofedHandoff = await spoofedWindow.lifecycle.open({ sessionId: blankId, handoffRestore: 'same-host-transfer' })
  assert.equal(spoofedHandoff.outcome.kind, 'unavailable',
    'a claimed foreign ppid must not authorize the handoff transfer')
  childOpen.outcome.handle.client?.release()
})

// Client reexec handoff is not available on Windows.
test.skipIf(process.platform === 'win32')('a handoff gap keeps the blank from a competitor and a dead child releases it', { timeout: 60000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'rbs-daemon-handoff-gap-preset')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const workspaceId = await seedWorkspace(host)
  const blankId = 'session-rbs-handoff-gap-blank'
  await seedBlank(host, workspaceId, blankId)
  const helpers = await startParentChildHelpers(life, 'handoff-gap')

  const competitor = await mountWindow(life, hostRuntime.carrier, (await startHelper(life)).identity)
  const staleCapture = competitor.lifecycle.captureWorkspaceNewConversation()
  assert.ok(staleCapture !== undefined)
  await competitor.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, staleCapture)

  const parentWindow = await mountWindow(life, hostRuntime.carrier, helpers.parentIdentity)
  const parentOpen = await parentWindow.lifecycle.open({ sessionId: blankId })
  assert.equal(parentOpen.outcome.kind, 'opened')
  if (parentOpen.outcome.kind !== 'opened') return
  assert.equal(parentWindow.allocation.holdForHandoff(blankId), true)
  parentOpen.outcome.handle.client?.release()
  const allocationService = host.ctx.get('piTuiSessionAllocation') as unknown as {
    recordOf(pid: number): { readonly claims: ReadonlyMap<number, string>; readonly handedOff: boolean } | undefined
  }
  const parentToken = [...(allocationService.recordOf(helpers.parentIdentity.pid)?.claims.entries() ?? [])]
    .find(([, sessionId]) => sessionId === blankId)?.[0]
  assert.ok(parentToken !== undefined, 'the parent gap hold has no exact Host token')
  assert.equal([...(allocationService.recordOf(helpers.parentIdentity.pid)?.claims.keys() ?? [])].includes(parentToken), true,
    'the authoritative Host record no longer holds the parent gap token')

  // While the parent is alive and holding X for the spawn gap, a same-workspace
  // competitor's stale proof must not take X.
  const competitorCreate = await competitor.lifecycle.create({ workspaceId, capture: staleCapture })
  assert.equal(competitorCreate.outcome.kind, 'created')
  if (competitorCreate.outcome.kind !== 'created') return
  assert.notEqual(competitorCreate.outcome.handle.session.id, blankId,
    'the parent gap hold excludes the same-workspace competitor')

  const childWindow = await mountWindow(life, hostRuntime.carrier, helpers.childIdentity)
  const childOpen = await childWindow.lifecycle.open({ sessionId: blankId, handoffRestore: 'same-host-transfer' })
  assert.equal(childOpen.outcome.kind, 'opened', `child handoff: ${childOpen.ownership}/${childOpen.outcome.kind}`)
  if (childOpen.outcome.kind !== 'opened') return

  const childClaims = (): string[] => [...(allocationService.recordOf(helpers.childIdentity.pid)?.claims.values() ?? [])]
  assert.equal(childClaims().includes(blankId), true, 'the child received X in the transfer')
  // A real generated parent sync after the transfer is a no-op for the
  // handed-off parent and must not remove the child's token. Await its actual
  // response; allocation.dispose() only launches the cut and returns.
  const lateParentSync = await parentWindow.client.remote.piTuiSessionAllocation.sync({
    identity: helpers.parentIdentity,
    revision: parentToken + 1,
    keep: [parentToken],
  }, new AbortController().signal)
  assert.equal(lateParentSync.ok, true, 'the late parent sync did not reach an authoritative response')
  assert.equal(childClaims().includes(blankId), true, 'the late parent cut removed the child claim')

  // The child process is the real terminal boundary while the parent stays
  // alive; its death is observed, then X is reusable.
  await helpers.killChild()
  assert.equal(helpers.parentAlive(), true, 'the positive control requires the parent to stay alive')
  const reuser = await mountWindow(life, hostRuntime.carrier, (await startHelper(life)).identity)
  const freshCapture = reuser.lifecycle.captureWorkspaceNewConversation()
  assert.ok(freshCapture !== undefined)
  await reuser.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, freshCapture)
  const reused = await reuser.lifecycle.create({ workspaceId, capture: freshCapture })
  assert.equal(reused.outcome.kind, 'created')
  if (reused.outcome.kind !== 'created') return
  assert.equal(reused.outcome.handle.session.id, blankId,
    'the dead child releases X while the competitor and parent remain alive')
  reused.outcome.handle.client?.release()
  competitorCreate.outcome.handle.client?.release()
})

// Client reexec handoff is not available on Windows.
test.skipIf(process.platform === 'win32')('a parent death before transfer refuses the child handoff without ordinary resume', { timeout: 60000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'rbs-daemon-handoff-dead-preset')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const workspaceId = await seedWorkspace(host)
  const blankId = 'session-rbs-handoff-dead-blank'
  await seedBlank(host, workspaceId, blankId)
  const helpers = await startParentChildHelpers(life, 'handoff-dead')

  const parentWindow = await mountWindow(life, hostRuntime.carrier, helpers.parentIdentity)
  const parentOpen = await parentWindow.lifecycle.open({ sessionId: blankId })
  assert.equal(parentOpen.outcome.kind, 'opened')
  if (parentOpen.outcome.kind !== 'opened') return
  assert.equal(parentWindow.allocation.holdForHandoff(blankId), true)
  parentOpen.outcome.handle.client?.release()
  await helpers.killParent()
  await waitFor('the parent birth is gone before the child transfer', () =>
    readKernelProcess(helpers.parentIdentity.pid).kind === 'gone', 10_000)

  const childWindow = await mountWindow(life, hostRuntime.carrier, helpers.childIdentity)
  const childHandoff = await childWindow.lifecycle.open({ sessionId: blankId, handoffRestore: 'same-host-transfer' })
  assert.equal(childHandoff.outcome.kind, 'unavailable',
    'a dead parent must not hand off, and the failed handoff must not become an ordinary resume')
  assert.equal(childWindow.client.sessions.binding(SessionId(blankId)), undefined,
    'the failed child handoff never gains the Session binding')
  const allocationService = host.ctx.get('piTuiSessionAllocation') as unknown as {
    recordOf(pid: number): { readonly claims: ReadonlyMap<number, string> } | undefined
  }
  assert.equal([...(allocationService.recordOf(helpers.childIdentity.pid)?.claims.values() ?? [])].includes(blankId), false,
    'the failed child handoff registered no claim')

  // The Session is untouched and an ordinary explicit open still works.
  const survivor = await mountWindow(life, hostRuntime.carrier, (await startHelper(life)).identity)
  const survivorOpen = await survivor.lifecycle.open({ sessionId: blankId })
  assert.equal(survivorOpen.outcome.kind, 'opened', 'the blank must survive a refused transfer')
  if (survivorOpen.outcome.kind !== 'opened') return
  survivorOpen.outcome.handle.client?.release()
})

test('an in-flight sync cannot swallow a release: the coalesced newer cut is dispatched', async t => {
  const cuts: Array<{ readonly revision: number; readonly keep: readonly number[] }> = []
  const pending: Array<(value: { readonly ok: true; readonly value: undefined }) => void> = []
  let claimSeq = 0
  const identity: KernelProcessIdentity = {
    platform: 'linux', pid: 4242, startTicks: '100', ppid: 1, pgid: 0, sid: 0, state: 'S',
  }
  const remote = {
    async allocate(request: { readonly revision: number; readonly kind: 'fresh' | 'workspace-new' }): Promise<{
      readonly ok: true
      readonly value: { readonly sessionId: string; readonly claimId: number }
    }> {
      claimSeq += 1
      const sessionId = request.kind === 'fresh' ? 'session-coalesce-a' : 'session-coalesce-x'
      return { ok: true, value: { sessionId, claimId: request.revision } }
    },
    async reserve(request: { readonly sessionId: string; readonly revision: number }): Promise<{
      readonly ok: true
      readonly value: { readonly sessionId: string; readonly claimId: number }
    }> {
      return { ok: true, value: { sessionId: request.sessionId, claimId: request.revision } }
    },
    sync(request: { readonly revision: number; readonly keep: readonly number[] }): Promise<{
      readonly ok: true
      readonly value: undefined
    }> {
      cuts.push({ revision: request.revision, keep: [...request.keep] })
      return new Promise(resolve => { pending.push(resolve) })
    },
  }
  const client = createSessionAllocationClient({
    remote: remote as never,
    generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} },
    identity,
  })
  const reference = (sessionId: string): MainSurfaceReference => ({
    sessionId,
    bindingIdentity: {},
    ready: Promise.resolve(),
    openState: () => ({ openState: 'open' }),
    release: () => {},
  })
  const first = client.beginAcquisition()
  const firstGrant = await first.allocate({ kind: 'fresh', workspaceId: 'ws-a', sessionId: 'session-coalesce-a' })
  const firstWrapper = first.bind(firstGrant, reference('session-coalesce-a'))
  first.end()
  const second = client.beginAcquisition()
  const secondGrant = await second.allocate({ kind: 'fresh', workspaceId: 'ws-a', sessionId: 'session-coalesce-b' })
  const secondWrapper = second.bind(secondGrant, reference('session-coalesce-b'))
  second.end()

  firstWrapper.release()
  await waitFor('the first coalesced sync is in flight', () => cuts.length === 1, 5_000)
  assert.deepEqual(cuts[0]!.keep, [secondGrant.claimId], 'the first cut still holds the second claim')
  // Release the second claim WHILE the first sync is awaiting its ACK.
  secondWrapper.release()
  pending[0]!({ ok: true, value: undefined })
  await waitFor('the newer coalesced cut is dispatched', () => cuts.length === 2, 5_000)
  assert.deepEqual(cuts[1]!.keep, [], 'the newer cut excludes the claim released during the in-flight sync')

  // Settle the newer cut, then close: the root still dispatches one final held
  // cut while the transport is legal. Yield once so the in-flight owner frees
  // the single-flight slot before the close.
  for (const resolve of pending.splice(0)) resolve({ ok: true, value: undefined })
  await new Promise<void>(resolve => setImmediate(resolve))
  const disposal = client.dispose()
  await waitFor('the final held cut is dispatched', () => cuts.length === 3, 5_000)
  for (const resolve of pending.splice(0)) resolve({ ok: true, value: undefined })
  await disposal
})

test('a failed release and an unreleased revision gap keep the exact claim, and close does not wait for the Host queue', async () => {
  const cuts: Array<{ readonly keep: readonly number[] }> = []
  const pending: Array<(value: { readonly ok: true; readonly value: undefined }) => void> = []
  let claimSeq = 0
  let throwOnRelease = true
  const identity: KernelProcessIdentity = {
    platform: 'linux', pid: 4343, startTicks: '200', ppid: 1, pgid: 0, sid: 0, state: 'S',
  }
  const remote = {
    async allocate(request: { readonly sessionId: string; readonly revision: number }): Promise<{
      readonly ok: true
      readonly value: { readonly sessionId: string; readonly claimId: number }
    }> {
      claimSeq += 1
      return { ok: true, value: { sessionId: request.sessionId, claimId: request.revision } }
    },
    async reserve(request: { readonly sessionId: string; readonly revision: number }): Promise<{
      readonly ok: true
      readonly value: { readonly sessionId: string; readonly claimId: number }
    }> {
      claimSeq += 1
      return { ok: true, value: { sessionId: request.sessionId, claimId: request.revision } }
    },
    sync(request: { readonly keep: readonly number[] }): Promise<{ readonly ok: true; readonly value: undefined }> {
      cuts.push({ keep: [...request.keep] })
      return new Promise(resolve => { pending.push(resolve) })
    },
  }
  void claimSeq
  const client = createSessionAllocationClient({
    remote: remote as never,
    generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} },
    identity,
  })
  const acquire = async (sessionId: string): Promise<{ readonly wrapper: MainSurfaceReference; readonly claimId: number }> => {
    const scope = client.beginAcquisition()
    const grant = await scope.allocate({ kind: 'fresh', workspaceId: 'ws-a', sessionId })
    const wrapper = scope.bind(grant, {
      sessionId,
      bindingIdentity: {},
      ready: Promise.resolve(),
      openState: () => ({ openState: 'open' }),
      release: () => { if (throwOnRelease) throw undefined },
    })
    scope.end()
    return { wrapper, claimId: grant.claimId }
  }
  const settle = async (count: number): Promise<void> => {
    await waitFor(`sync ${String(count)} dispatched`, () => cuts.length === count, 5_000)
    for (const resolve of pending.splice(0)) resolve({ ok: true, value: undefined })
    await new Promise<void>(resolve => setImmediate(resolve))
  }

  const first = await acquire('session-release-throws')
  let threw = false
  try { first.wrapper.release() } catch (error) { threw = true; if (error !== undefined) throw new Error('the wrapper did not preserve the thrown non-Error value') }
  assert.equal(threw, true, 'a thrown non-Error release is still a failure')
  throwOnRelease = false
  const second = await acquire('session-release-succeeds')
  second.wrapper.release()
  await settle(1)
  assert.deepEqual(cuts[0]!.keep, [first.claimId],
    'the failed release keeps the exact claim; the succeeded release is removed')

  const gap = await acquire('session-gap-unreleased')
  client.beginRevisionGap('session-gap-unreleased')
  client.endRevisionGap()
  const fourth = await acquire('session-gap-trigger')
  fourth.wrapper.release()
  await settle(2)
  assert.deepEqual([...cuts[1]!.keep].sort(), [first.claimId, gap.claimId].sort(),
    'an unreleased old revision claim is not removed by the gap end')

  gap.wrapper.release()
  await settle(3)
  assert.deepEqual(cuts[2]!.keep, [first.claimId],
    'the same claim is removed only after its real reference proves release')

  // Close dispatches one final held cut and returns without waiting for the
  // Host FIFO; the unproven token is never cleared locally.
  const disposal = client.dispose()
  await waitFor('the final held cut is dispatched', () => cuts.length === 4, 5_000)
  assert.deepEqual(cuts[3]!.keep, [first.claimId], 'the final cut keeps the unproven claim')
  await disposal
  for (const resolve of pending.splice(0)) resolve({ ok: true, value: undefined })
})

test('a post-dispatch gateway cancellation stays indeterminate and its unadopted Host claim is revoked by a later cut', { timeout: 60000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'rbs-daemon-cancel-preset')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const workspaceId = await seedWorkspace(host)
  const blankId = 'session-rbs-cancel-blank'
  await seedBlank(host, workspaceId, blankId)
  const helper = await startHelper(life)
  const window = await mountWindow(life, hostRuntime.carrier, helper.identity)

  const capture = window.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await window.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId }, undefined, capture)
  const held = holdFirstHostCreate(host, life)
  const controller = new AbortController()
  const pending = window.lifecycle.create({ workspaceId, capture, signal: controller.signal })
  await held.entered
  // The Host has dispatched (and will settle) the official create; the
  // official Gateway returns gateway/cancelled after the reply arrives.
  controller.abort()
  held.release()
  const result = await pending
  assert.equal(result.ownership, 'superseded', 'the aborted create no longer owns the surface')
  assert.equal(result.outcome.kind, 'indeterminate',
    'a post-dispatch cancellation may have published; it is never a definite cancellation')
  assert.equal(held.requests.length, 1, 'the cancellation causes no second official create')

  const allocationService = host.ctx.get('piTuiSessionAllocation') as unknown as {
    recordOf(pid: number): { readonly claims: ReadonlyMap<number, string> } | undefined
  }
  assert.equal([...(allocationService.recordOf(helper.identity.pid)?.claims.values() ?? [])].includes(blankId), true,
    'the Host committed the actual claim before its reply was cancelled')
  assert.equal(window.client.sessions.binding(SessionId(blankId)), undefined,
    'the Client never adopts the identity from an indeterminate reply')

  // A later legal cut from the SAME root revokes the un-adopted provisional
  // token; no retry or second create is involved.
  void window.allocation.dispose()
  await waitFor('the later cut revokes the un-adopted Host claim', () =>
    ![...(allocationService.recordOf(helper.identity.pid)?.claims.values() ?? [])].includes(blankId), 10_000)
})

test('the real wire refuses a foreign process birth, a stale revision, an unheld keep token and an unprovable handoff', { timeout: 60000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'rbs-daemon-refusal-preset')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const workspaceId = await seedWorkspace(host)
  const helper = await startHelper(life)
  const other = await startHelper(life)
  const window = await mountWindow(life, hostRuntime.carrier, helper.identity)
  const remote = window.client.remote.piTuiSessionAllocation
  const signal = new AbortController().signal
  const controller = host.ctx.get('sessionController') as unknown as {
    create(request: unknown): Promise<{ readonly sessionId: string }>
  }
  const officialCreates: unknown[] = []
  const originalCreate = controller.create
  controller.create = async function recorded(this: unknown, request: unknown) {
    officialCreates.push(request)
    return await originalCreate.call(this, request)
  }
  life.defer(() => { controller.create = originalCreate })

  // A claimed identity whose birth fields do not match the live process at
  // that pid is a definite owner refusal (PID reuse/mismatch) with zero create.
  const foreign = await remote.allocate({
    kind: 'workspace-new',
    workspaceId,
    candidateIds: [],
    identity: corruptedBirth(other.identity),
    revision: 1,
    keep: [],
  }, signal)
  assert.equal(foreign.ok, false)
  assert.equal(foreign.ok === false ? foreign.error.code : undefined, 'session/allocation-owner-invalid')

  // One real claim, then the closed refusal vocabulary on the same record.
  const first = await remote.allocate({
    kind: 'workspace-new',
    workspaceId,
    candidateIds: [],
    identity: helper.identity,
    revision: 1,
    keep: [],
  }, signal)
  assert.equal(first.ok, true)
  const stale = await remote.sync({ identity: helper.identity, revision: 1, keep: [] }, signal)
  assert.equal(stale.ok, false)
  assert.equal(stale.ok === false ? stale.error.code : undefined, 'session/allocation-stale')
  const unheld = await remote.sync({ identity: helper.identity, revision: 2, keep: [999] }, signal)
  assert.equal(unheld.ok, false)
  assert.equal(unheld.ok === false ? unheld.error.code : undefined, 'session/allocation-claim-invalid')
  // A handoff from a process with no recorded parent claim is refused.
  const handoff = await remote.reserve({
    identity: helper.identity,
    revision: 3,
    keep: [],
    sessionId: 'session-rbs-handoff-target',
    handoff: true,
  }, signal)
  assert.equal(handoff.ok, false)
  assert.equal(handoff.ok === false ? handoff.error.code : undefined, 'session/allocation-handoff-invalid')

  // A named fresh identity already claimed by ANOTHER live window is a
  // definite pre-create refusal with zero additional official create.
  const freshId = 'session-rbs-fresh-conflict'
  const firstFresh = await remote.allocate({
    kind: 'fresh',
    workspaceId,
    sessionId: freshId,
    identity: helper.identity,
    revision: 4,
    // The first allocation's token is still held.
    keep: [1],
  }, signal)
  assert.equal(firstFresh.ok, true)
  const createsBeforeConflict = officialCreates.length
  const hostRowsWithFresh = (): number =>
    host.ctx.sessions.list().filter(session => String(session.id) === freshId).length
  assert.equal(hostRowsWithFresh(), 1)
  const otherWindow = await mountWindow(life, hostRuntime.carrier, other.identity)
  const conflict = await otherWindow.client.remote.piTuiSessionAllocation.allocate({
    kind: 'fresh',
    workspaceId,
    sessionId: freshId,
    identity: other.identity,
    revision: 1,
    keep: [],
  }, signal)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.ok === false ? conflict.error.code : undefined, 'session/allocation-occupied')
  assert.equal(officialCreates.length, createsBeforeConflict,
    'the occupied fresh identity dispatches ZERO additional official create calls')
  assert.equal(hostRowsWithFresh(), 1, 'the occupied fresh identity still has exactly one durable row')
  assert.equal(otherWindow.client.sessions.binding(SessionId(freshId)), undefined,
    'the refused window never gains the other window\'s Session binding')
})

test('allocation liveness classification keeps unknown records and reclaims proven terminal births', () => {
  const base = { pid: 7, identity: { platform: 'linux', pid: 7, startTicks: '100', ppid: 1, pgid: 7, sid: 7, state: 'S' }, highWaterRevision: 1, claims: new Map<number, string>(), handedOff: false } as const
  const record: SessionAllocationRecord = { ...base, claims: new Map(base.claims) }
  const read = (observation: KernelObservation) => () => observation
  const alive: KernelObservation = { kind: 'alive', identity: { ...base.identity } }
  assert.equal(classifyAllocationRecord(record, read(alive)), 'alive')
  assert.equal(classifyAllocationRecord(record, read({ kind: 'unknown', code: 'ACCESS_DENIED' })), 'unknown')
  assert.equal(classifyAllocationRecord(record, read({ kind: 'gone' })), 'dead')
  const reused: KernelObservation = { kind: 'alive', identity: { ...base.identity, startTicks: '101' } }
  assert.equal(classifyAllocationRecord(record, read(reused)), 'dead')
  const zombie: KernelObservation = { kind: 'alive', identity: { ...base.identity, state: 'Z' } }
  assert.equal(classifyAllocationRecord(record, read(zombie)), 'dead')
  assert.equal(isTerminalKernelObservation(alive), false)
  assert.equal(isTerminalKernelObservation(zombie), true)
})
