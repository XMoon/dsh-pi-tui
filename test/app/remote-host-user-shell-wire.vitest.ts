import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { RemoteHostShellCompletionPort } from '../../src/runtime/remote/host-shell-completion-remote.ts'
import { SupersededReadError } from '../../src/runtime/read-error.ts'
import { RemoteHostUserShellPort } from '../../src/runtime/remote/host-user-shell-remote.ts'
import type { RemoteConnectionGenerationSource } from '../../src/runtime/remote/session-reader-remote.ts'
import type {
  HostUserShellRunOutcome,
  PiTuiHostUserShellNamespace,
} from '../../src/runtime/remote/pi-tui-host-user-shell-contract.ts'
import {
  HostUserShellOutcomeUnknownError,
  HostUserShellSandboxRunnerError,
  MAX_HOST_USER_SHELL_STREAM_BYTES,
  type HostUserShellOutcome,
} from '../../src/runtime/host-user-shell-port.ts'
import type { HostShellCompletionOutcome } from '../../src/runtime/host-shell-completion-port.ts'
import { createRemoteClientRuntime, type RemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime, type RemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteApplicationHostFixture, waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

interface Wire {
  readonly host: Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>
  readonly hostRuntime: RemoteHostRuntime
  readonly client: RemoteClientRuntime
  readonly shell: RemoteHostUserShellPort
  readonly completion: RemoteHostShellCompletionPort
  dispose(): Promise<void>
}

async function mountWire(life: ReturnType<typeof testLifecycle>, preset: string): Promise<Wire> {
  const host = await createRemoteApplicationHostFixture(life, preset)
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  const remote = client.remote.piTuiHostUserShell
  const namespace: PiTuiHostUserShellNamespace = {
    complete: (...args) => remote.complete(...args),
    completeWorkspace: (...args) => remote.completeWorkspace(...args),
    run: (...args) => remote.run(...args),
  }
  const shell = new RemoteHostUserShellPort(namespace, client.connection.generation)
  const completion = new RemoteHostShellCompletionPort(namespace, client.connection.generation)
  let disposed = false
  return {
    host,
    hostRuntime,
    client,
    shell,
    completion,
    async dispose() {
      if (disposed) return
      disposed = true
      await client.dispose()
      await hostRuntime.dispose()
      await host.dispose()
    },
  }
}

async function createSession(wire: Wire, sessionId: string): Promise<string> {
  const hostAgent = await wire.host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke' }, { cwd: wire.host.anchorDir })
  assert.strictEqual(wire.host.ctx.agents.get(SessionId(sessionId)), hostAgent)
  assert.strictEqual(wire.host.ctx.sessions.get(SessionId(sessionId)), hostAgent.session)
  return wire.host.ctx.workingDirectory.get(hostAgent.session)
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

test('one authenticated one-shot Gateway invocation returns bounded output and the real exit fact', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountWire(life, 'm6-f1-real-gateway-shell')
  try {
    const sessionId = 'm6-f1-real-gateway-shell-session'
    const hostCwd = await createSession(wire, sessionId)
    const retained = wire.client.sessions.retain(SessionId(sessionId), { source: 'tuiMainView' })
    await retained.ready
    try {
      const outcome = await wire.shell.execute({
        sessionId,
        cwd: hostCwd,
        command: "for ((i=0;i<512;i++)); do printf '%200s\\n' ''; done; printf 'BOUNDED_TAIL_20261110\\n'; exit 7",
        policy: 'bypass',
        signal: new AbortController().signal,
      })
      assert.equal(outcome.kind, 'settled', JSON.stringify(outcome))
      if (outcome.kind !== 'settled') throw new Error('expected a settled one-shot result')
      assert.deepEqual(outcome.result.exit, { kind: 'exit', code: 7 })
      assert.equal(outcome.result.stdout.truncated, true)
      assert.equal(outcome.result.stdout.text.endsWith('BOUNDED_TAIL_20261110\n'), true)
      assert.ok(Buffer.byteLength(outcome.result.stdout.text, 'utf8') <= MAX_HOST_USER_SHELL_STREAM_BYTES)
      assert.equal(typeof outcome.result.stdout.spillPath, 'string',
        'the official collect/spill disposition names a Host-local full-output file')
      assert.deepEqual(outcome.result.stderr, { text: '', truncated: false })
      assert.equal(outcome.result.sandboxDenied, false)
    } finally {
      retained.release()
    }
  } finally {
    await wire.dispose()
  }
})

test('raw Bash `$!`/`wait` and separate stdout/stderr FDs cross the Remote one-shot result', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountWire(life, 'm6-f1-real-gateway-shell-wait')
  try {
    const sessionId = 'm6-f1-real-gateway-shell-wait-session'
    const hostCwd = await createSession(wire, sessionId)
    const retained = wire.client.sessions.retain(SessionId(sessionId), { source: 'tuiMainView' })
    await retained.ready
    try {
      const outcome = await wire.shell.execute({
        sessionId,
        cwd: hostCwd,
        command: "sleep 0.05 & p=$!; wait \"$p\"; printf 'WAIT=%s PID=%s\\n' \"$?\" \"$p\"; printf 'FD_OUT\\n'; printf 'FD_ERR\\n' >&2",
        policy: 'bypass',
        signal: new AbortController().signal,
      })
      assert.equal(outcome.kind, 'settled', JSON.stringify(outcome))
      if (outcome.kind !== 'settled') throw new Error('expected a settled run')
      assert.deepEqual(outcome.result.exit, { kind: 'exit', code: 0 })
      assert.match(outcome.result.stdout.text, /WAIT=0 PID=\d+/u)
      assert.ok(outcome.result.stdout.text.includes('FD_OUT'))
      assert.ok(!outcome.result.stdout.text.includes('FD_ERR'), 'stderr is not relayed into stdout')
      assert.equal(outcome.result.stderr.text, 'FD_ERR\n')
    } finally {
      retained.release()
    }
  } finally {
    await wire.dispose()
  }
})

test('a cancellation aborts the one-shot Host run and cleans up the managed range once', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountWire(life, 'm6-f1-real-gateway-shell-cancel')
  const scratch = life.tempDir('f1-wire-cancel-')
  const counter = join(scratch, 'invocations.txt')
  const childPidFile = join(scratch, 'child.pid')
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  try {
    const sessionId = 'm6-f1-real-gateway-shell-cancel-session'
    const hostCwd = await createSession(wire, sessionId)
    const retained = wire.client.sessions.retain(SessionId(sessionId), { source: 'tuiMainView' })
    await retained.ready
    try {
      const controller = new AbortController()
      const pending = wire.shell.execute({
        sessionId,
        cwd: hostCwd,
        command: `printf x >> ${shellQuote(counter)}; sleep 30 & child=$!; printf '%s\\n' "$child" > ${shellQuote(childPidFile)}; wait "$child"`,
        policy: 'bypass',
        signal: controller.signal,
      })
      await waitFor('the Host publishes its child PID', () => existsSync(childPidFile) && /^\d+$/u.test(readFileSync(childPidFile, 'utf8').trim()), 5_000)
      assert.equal(existsSync(counter), true, 'the Host command really started once')
      const childPid = Number(readFileSync(childPidFile, 'utf8').trim())
      assert.ok(Number.isInteger(childPid) && childPid > 0, 'the background child pid was published')
      assert.equal(isAlive(childPid), true, 'the managed background child is alive before cancellation')
      controller.abort()
      // Official gateway folding boundary (issue #908): aborting the caller
      // fetch makes the gateway return gateway/cancelled before a late Host
      // failure reply can be read, so today's production wire settles the
      // cancellation here. The port mapping for a Host failure delivered after
      // abort is pinned by the adapter mapping test below; making the failure
      // observable end-to-end needs the official gateway to stop discarding
      // post-abort settlements.
      await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === 'AbortError')
      await waitFor('managed background child exits', () => !isAlive(childPid), 10_000)
      assert.equal(isAlive(childPid), false, 'the managed range (including the background child) was cleaned up')
      assert.equal(readFileSync(counter, 'utf8'), 'x', 'the cancelled Host command is never replayed')
    } finally {
      retained.release()
    }
  } finally {
    await wire.dispose()
  }
})

test('the official Gateway denies a real non-owner Peer before Host dispatch', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountWire(life, 'm6-f1-gateway-viewer-shell-refusal')
  const signal = new AbortController().signal
  const peer = wire.host.ctx.connection.createPeer({ principal: { kind: 'test-guest', guest: 'm6-f1-viewer' }, interactions: 'none' })
  assert.notEqual(peer.principal.kind, 'owner')
  try {
    const endpoint = 'piTuiHostUserShell/run'
    const sessionId = 'shell-permission-target'
    const cwd = await createSession(wire, sessionId)
    const marker = join(life.tempDir('shell-permission-marker-'), 'owner-only')
    const command = `printf x > ${shellQuote(marker)}`
    const payload = {
      args: {
        sessionId,
        expectedCwd: cwd,
        command,
        policy: 'bypass',
      },
    }
    let refusal: unknown
    try {
      const items = await wire.host.ctx.typertGateway.wireStream.open(
        endpoint,
        payload,
        (async function* () {})(),
        peer,
        signal,
      )
      for await (const _item of items) { /* a denial must never yield */ }
    } catch (error) {
      refusal = error
    }
    assert.ok(refusal instanceof Error, 'the real non-owner call is refused before Host dispatch')
    assert.equal((refusal as Error & { code?: string }).code, 'remote-access/denied')
    assert.match((refusal as Error).message, /piTuiHostUserShell\/run: access denied \(no-allow\)/u)
    assert.equal(existsSync(marker), false)
    const admitted = await wire.shell.execute({ sessionId, cwd, command, policy: 'bypass', signal })
    assert.equal(admitted.kind, 'settled')
    assert.equal(readFileSync(marker, 'utf8'), 'x')
  } finally {
    await peer.dispose()
    await wire.dispose()
  }
})

test('the same authenticated Host namespace answers read-only Host completion', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountWire(life, 'm6-f1-real-gateway-completion')
  const sessionId = 'm6-f1-real-gateway-completion-session'
  try {
    await createSession(wire, sessionId)
    const retained = wire.client.sessions.retain(SessionId(sessionId), { source: 'tuiMainView' })
    await retained.ready
    try {
      const outcome = await wire.completion.complete({
        target: { kind: 'session', sessionId },
        request: { kind: 'commands', prefix: 'ba' },
        signal: new AbortController().signal,
      })
      assert.equal(outcome.kind, 'ok')
      if (outcome.kind !== 'ok') throw new Error('Host command completion was unavailable')
      assert.ok(outcome.candidates.includes('bash'))
      const git = await wire.completion.complete({
        target: { kind: 'session', sessionId },
        request: { kind: 'subcommands', command: 'git', prefix: 'che' },
        signal: new AbortController().signal,
      })
      assert.equal(git.kind, 'ok')
      if (git.kind !== 'ok') throw new Error('Host Git subcommand completion was unavailable')
      assert.ok(git.candidates.includes('checkout'), `the real Host Git command list was ${JSON.stringify(git.candidates)}`)
    } finally {
      retained.release()
    }
  } finally {
    await wire.dispose()
  }
})

test('the Client refuses a Workspace completion target with ZERO Host dispatch', async () => {
  const { namespace, calls } = completionNamespace()
  const port = new RemoteHostShellCompletionPort(namespace, generationOf())
  for (const target of [
    { kind: 'workspace' as const, workspaceId: 'workspace-a' },
    { kind: 'workspace' as const, workspaceId: 'workspace-a', selectionRevision: 2 },
    { kind: 'unselected' as const },
  ]) {
    assert.deepEqual(await port.complete({
      target,
      request: { kind: 'commands', prefix: 'ba' },
      signal: new AbortController().signal,
    }), { kind: 'unavailable', reason: 'Host shell completion requires a live Session' })
  }
  assert.deepEqual(calls, [], 'sessionless completion never reaches the Host completeWorkspace endpoint')
})

// ── Remote adapter mapping (unary outcomes, not a transport stream) ─────────

function fakeNamespace(run: PiTuiHostUserShellNamespace['run']): PiTuiHostUserShellNamespace {
  return {
    run,
    complete: async () => ({ ok: true, value: { kind: 'ok', candidates: [] } }),
    completeWorkspace: async () => ({ ok: true, value: { kind: 'ok', candidates: [] } }),
  }
}

/** A completion namespace that records every dispatch, so a target that must
 *  dispatch NOTHING is proven by an empty log instead of a mock answer. */
function completionNamespace() {
  const calls: { method: 'complete' | 'completeWorkspace'; id: string }[] = []
  const namespace: PiTuiHostUserShellNamespace = {
    run: async () => ({ ok: true, value: { kind: 'refused', reason: 'invalid-request', message: 'unused' } }),
    complete: async (sessionId) => {
      calls.push({ method: 'complete', id: sessionId })
      return { ok: true, value: { kind: 'ok', candidates: ['session-candidate'] } }
    },
    completeWorkspace: async (workspaceId) => {
      calls.push({ method: 'completeWorkspace', id: workspaceId })
      return { ok: true, value: { kind: 'ok', candidates: ['workspace-candidate'] } }
    },
  }
  return { namespace, calls }
}

function generationOf(): RemoteConnectionGenerationSource {
  const snapshot = {}
  return { getSnapshot: () => snapshot as never, subscribe: () => () => {} }
}

function requestOf(overrides: Partial<Parameters<RemoteHostUserShellPort['execute']>[0]> = {}) {
  return {
    sessionId: 'session-a',
    cwd: '/workspace',
    command: 'true',
    policy: 'bypass' as const,
    signal: new AbortController().signal,
    ...overrides,
  }
}

const settledOutcome: HostUserShellRunOutcome = {
  kind: 'settled',
  result: {
    exit: { kind: 'exit', code: 0 },
    stdout: { text: 'ok\n', truncated: false },
    stderr: { text: '', truncated: false },
    sandboxDenied: false,
    aborted: false,
    timedOut: false,
  },
}

test('the Remote completion adapter dispatches each target to its own official method', async () => {
  const { namespace, calls } = completionNamespace()
  const port = new RemoteHostShellCompletionPort(namespace, generationOf())
  const session = await port.complete({
    target: { kind: 'session', sessionId: 'session-a' },
    request: { kind: 'commands', prefix: 'ba' },
    signal: new AbortController().signal,
  })
  const workspace = await port.complete({
    target: { kind: 'workspace', workspaceId: 'workspace-a' },
    request: { kind: 'commands', prefix: 'ba' },
    signal: new AbortController().signal,
  })
  const unselected = await port.complete({
    target: { kind: 'unselected' },
    request: { kind: 'commands', prefix: 'ba' },
    signal: new AbortController().signal,
  })
  assert.deepEqual(calls, [{ method: 'complete', id: 'session-a' }],
    'only a live Session target dispatches; workspace and unselected targets dispatch nothing')
  assert.deepEqual(session, { kind: 'ok', candidates: ['session-candidate'] })
  assert.deepEqual(workspace, { kind: 'unavailable', reason: 'Host shell completion requires a live Session' })
  assert.equal(unselected.kind, 'unavailable')
})

test('a completion reply that lands after the Connection generation changed is superseded, never applied', async () => {
  let current: unknown = {}
  const generation: RemoteConnectionGenerationSource = {
    getSnapshot: () => current as never,
    subscribe: () => () => {},
  }
  const { namespace } = completionNamespace()
  const delayed: PiTuiHostUserShellNamespace = {
    ...namespace,
    complete: async () => {
      current = {}
      return { ok: true, value: { kind: 'ok', candidates: ['late'] } }
    },
  }
  const port = new RemoteHostShellCompletionPort(delayed, generation)
  await assert.rejects(
    () => port.complete({
      target: { kind: 'session', sessionId: 'session-a' },
      request: { kind: 'commands', prefix: 'ba' },
      signal: new AbortController().signal,
    }),
    SupersededReadError,
  )
})

test('a Host completion failure is an unavailable fact, never an empty ok', async () => {
  const { namespace } = completionNamespace()
  const failing: PiTuiHostUserShellNamespace = {
    ...namespace,
    complete: async () => ({
      ok: false,
      error: { code: 'gateway/invocation-unavailable', message: 'session refused' },
    }) as unknown as RemoteResult<HostShellCompletionOutcome>,
  }
  const port = new RemoteHostShellCompletionPort(failing, generationOf())
  const outcome = await port.complete({
    target: { kind: 'session', sessionId: 'session-a' },
    request: { kind: 'commands', prefix: 'ba' },
    signal: new AbortController().signal,
  })
  assert.deepEqual(outcome, { kind: 'unavailable', reason: 'session refused' })
})

test('the Remote adapter maps a refusal to unavailable and keeps the Host message', async () => {
  const port = new RemoteHostUserShellPort(fakeNamespace(async () => ({
    ok: true,
    value: { kind: 'refused', reason: 'policy-unavailable', message: 'nothing executed' },
  })), generationOf())
  const outcome: HostUserShellOutcome = await port.execute(requestOf())
  assert.deepEqual(outcome, { kind: 'unavailable', reason: { reason: 'policy-unavailable', message: 'nothing executed' } })
})

test('a lost one-shot response is an unknown outcome, never a replay', async () => {
  let calls = 0
  const port = new RemoteHostUserShellPort(fakeNamespace(async () => { calls++; throw new Error('carrier lost') }), generationOf())
  await assert.rejects(() => port.execute(requestOf()), HostUserShellOutcomeUnknownError)
  assert.equal(calls, 1, 'an indeterminate execution must never replay')
  const gatewayFailure = new RemoteHostUserShellPort(fakeNamespace(async () => ({
    ok: false,
    error: { code: 'gateway/invocation-unavailable', message: 'unavailable' },
  }) as unknown as RemoteResult<HostUserShellRunOutcome>), generationOf())
  await assert.rejects(() => gatewayFailure.execute(requestOf()), HostUserShellOutcomeUnknownError)
})

test('a Host sandbox-runner/execution failure keeps its truthful error class', async () => {
  const runner = new RemoteHostUserShellPort(fakeNamespace(async () => ({
    ok: true,
    value: { kind: 'failed', phase: 'sandbox-runner', message: 'runner failed' },
  })), generationOf())
  await assert.rejects(() => runner.execute(requestOf()), HostUserShellSandboxRunnerError)
  const infrastructure = new RemoteHostUserShellPort(fakeNamespace(async () => ({
    ok: true,
    value: { kind: 'failed', phase: 'infrastructure', message: 'lost after start' },
  })), generationOf())
  await assert.rejects(() => infrastructure.execute(requestOf()), HostUserShellOutcomeUnknownError)
})

// Official gateway boundary (issue #908 RFL-001): the pinned Client gateway
// folds every post-abort RPC settlement into gateway/cancelled, so today's real
// wire never delivers a Host `failed` outcome after Esc. These cases pin the
// adapter classification for any such non-cancellation reply that is delivered
// (e.g. after an official gateway fix) and for the gateway-cancelled path that
// today's abort actually produces.
test('the Remote port keeps a Host failure delivered after abort distinct from gateway cancellation', async () => {
  for (const outcome of [
    { kind: 'failed' as const, phase: 'infrastructure' as const, message: 'managed range not empty after abort' },
    { kind: 'failed' as const, phase: 'sandbox-runner' as const, message: 'runner failed after abort' },
  ]) {
    const controller = new AbortController()
    const port = new RemoteHostUserShellPort(fakeNamespace(async () => {
      controller.abort()
      return { ok: true, value: outcome }
    }), generationOf())
    await assert.rejects(() => port.execute(requestOf({ signal: controller.signal })), error => {
      if (outcome.phase === 'sandbox-runner') return error instanceof HostUserShellSandboxRunnerError
      return error instanceof HostUserShellOutcomeUnknownError && error.message.includes('managed range not empty after abort')
    })
  }
  const controller = new AbortController()
  const gatewayFailure = new RemoteHostUserShellPort(fakeNamespace(async () => {
    controller.abort()
    return {
      ok: false,
      error: { code: 'gateway/internal', message: 'carrier failure during cancellation' },
    } as unknown as RemoteResult<HostUserShellRunOutcome>
  }), generationOf())
  await assert.rejects(() => gatewayFailure.execute(requestOf({ signal: controller.signal })),
    error => error instanceof HostUserShellOutcomeUnknownError)

  const clean = new AbortController()
  const cancelled = new RemoteHostUserShellPort(fakeNamespace(async () => {
    clean.abort()
    return {
      ok: false,
      error: { code: 'gateway/cancelled', message: 'caller aborted' },
    } as unknown as RemoteResult<HostUserShellRunOutcome>
  }), generationOf())
  await assert.rejects(() => cancelled.execute(requestOf({ signal: clean.signal })),
    error => error instanceof Error && error.name === 'AbortError',
    'the gateway/cancelled reply that today\'s aborted wire always folds to stays a cancellation')
})

test('a settled reply that lands after the Connection generation changed is UNKNOWN, never a stale result', async () => {
  const snapshot = {}
  let current: unknown = snapshot
  const generation: RemoteConnectionGenerationSource = {
    getSnapshot: () => current as never,
    subscribe: () => () => {},
  }
  const port = new RemoteHostUserShellPort(fakeNamespace(async () => {
    // The mux drops and reconnects while the unary call is in flight; the
    // reply then lands against a REPLACED generation. The terminal fact is
    // lost, so even a settled reply must not be accepted as authoritative.
    current = {}
    return { ok: true, value: settledOutcome }
  }), generation)
  await assert.rejects(() => port.execute(requestOf()), HostUserShellOutcomeUnknownError)
})

test('a settled one-shot result crosses the adapter unchanged and a disconnected Host is unavailable', async () => {
  const port = new RemoteHostUserShellPort(fakeNamespace(async () => ({ ok: true, value: settledOutcome })), generationOf())
  assert.deepEqual(await port.execute(requestOf()), { kind: 'settled', result: settledOutcome.result })
  let dispatched = 0
  const disconnected = new RemoteHostUserShellPort(
    fakeNamespace(async () => { dispatched++; return { ok: true, value: settledOutcome } }),
    { getSnapshot: () => undefined, subscribe: () => () => {} },
  )
  const outcome = await disconnected.execute(requestOf())
  assert.equal(outcome.kind, 'unavailable')
  if (outcome.kind !== 'unavailable') throw new Error('expected an unavailable disconnected Host')
  assert.equal(outcome.reason.reason, 'carrier-gap')
  assert.equal(dispatched, 0)
})
