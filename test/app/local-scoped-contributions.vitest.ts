/**
 * Headless integration of the ONE Host-entry shared scoped-contribution owner.
 *
 * The real kernel is injected as a controllable seam here: these cases prove
 * the owner's exclusive exact-Agent reservation, its real-terminal retirement
 * responsibility and its unconfirmed fence. The official kernel's own
 * Fiber/maintenance behavior remains covered by `local-acp-scoped-mcp.vitest.ts`,
 * and real OS/process behavior belongs to the installed Split Process lane.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { AcpScopedMcpError, type AcpScopedMcpLease } from '../../src/app/remote-process/local-acp-scoped-mcp.ts'
import {
  ScopedContributionError,
  ScopedContributionsOwner,
  ScopedSystemPromptAppendError,
  SCOPED_SYSTEM_PROMPT_APPEND_SECTION_ORDER,
  type ScopedContributionAgent,
  type ScopedContributionsOwnerDeps,
} from '../../src/app/remote-process/local-scoped-contributions.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'

const QUIET_DIAG: Diag = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  dispose: () => {},
}

interface FakeAgent extends ScopedContributionAgent {
  readonly session: { readonly id: string; readonly header: { readonly cwd: string } }
}

function makeAgent(id: string, section?: (input: {
  readonly name: string
  readonly order: number
  readonly interpolate: boolean
  readonly text: (assembly: { readonly scope?: unknown }) => string
}) => () => void): FakeAgent {
  return {
    id,
    session: { id, header: { cwd: '/work' } },
    status: 'idle',
    ctx: {
      get: (name: string) => name === 'systemPrompt' && section !== undefined ? { section } : undefined,
    },
  }
}

function makeLease(agent: FakeAgent, serverName = 's1'): AcpScopedMcpLease {
  return { agent: agent as never, session: agent.session, serverNames: [serverName], servers: [] }
}

interface OwnerHarness {
  readonly owner: ScopedContributionsOwner
  readonly disposeAgent: (agent: object) => void
  readonly servers: readonly { readonly name: string; readonly command: string; readonly args: readonly string[]; readonly env: readonly never[] }[]
}

type MountInput = Parameters<NonNullable<ScopedContributionsOwnerDeps['mount']>>[0]

function harness(live: Map<string, FakeAgent>, options: {
  readonly mount?: (input: MountInput) => Promise<AcpScopedMcpLease>
  readonly retire?: (lease: AcpScopedMcpLease) => Promise<void>
  readonly verifyTerminal?: (lease: AcpScopedMcpLease) => Promise<void>
  readonly warn?: Diag['warn']
} = {}): OwnerHarness {
  const disposed: Array<(agent: object) => void> = []
  const owner = new ScopedContributionsOwner({
    isExactLive: (agent, session) => {
      const current = live.get(agent.id)
      return current === agent && agent.session === session
    },
    tools: () => ({ getAll: () => [] }),
    subscribeAgentDisposed: listener => {
      disposed.push(listener)
      return () => {}
    },
    diag: { ...QUIET_DIAG, warn: options.warn ?? QUIET_DIAG.warn },
    ...options.mount === undefined ? {} : { mount: options.mount },
    ...options.retire === undefined ? {} : { retire: options.retire },
    ...options.verifyTerminal === undefined ? {} : { verifyTerminal: options.verifyTerminal },
  })
  return {
    owner,
    disposeAgent: agent => { for (const listener of disposed) listener(agent) },
    servers: [{ name: 's1', command: '/bin/true', args: [], env: [] }],
  }
}

test('the shared owner refuses a second exact-Agent MCP reservation until the first real terminal', async () => {
  const agent = makeAgent('OWN1')
  const live = new Map([[agent.id, agent]])
  const mountGate = Promise.withResolvers<AcpScopedMcpLease>()
  let mounts = 0
  const { owner, servers } = harness(live, {
    mount: async () => {
      mounts += 1
      if (mounts === 1) return await mountGate.promise
      return makeLease(agent)
    },
    retire: async () => {},
  })
  const first = owner.reserveMcp({
    agent, session: agent.session, servers,
    stillCurrent: () => 'current',
  })
  assert.throws(
    () => owner.reserveMcp({ agent, session: agent.session, servers, stillCurrent: () => 'current' }),
    (error: unknown) => error instanceof ScopedContributionError && error.code === 'CONFLICT',
  )
  mountGate.resolve(makeLease(agent))
  await first.ready
  first.retire()
  await first.retired
  const successor = owner.reserveMcp({ agent, session: agent.session, servers, stillCurrent: () => 'current' })
  await successor.ready
  successor.retire()
  await successor.retired
  owner.dispose()
})

test('a pending mount that fails before owning a Fiber releases its exact-Agent reservation', async () => {
  const agent = makeAgent('OWN4')
  const live = new Map([[agent.id, agent]])
  const mountGate = Promise.withResolvers<AcpScopedMcpLease>()
  let mounts = 0
  let retireAttempts = 0
  const { owner, servers } = harness(live, {
    mount: async () => {
      mounts += 1
      if (mounts === 1) return await mountGate.promise
      return makeLease(agent)
    },
    retire: async () => { retireAttempts += 1 },
  })
  const pending = owner.reserveMcp({
    agent, session: agent.session, servers,
    stillCurrent: () => 'current',
  })
  // The root close / caller cancel wins while the kernel mount is pending.
  pending.retire()
  mountGate.reject(new AcpScopedMcpError('START_FAILED', 'the pending mount failed before owning a Fiber'))
  await assert.rejects(pending.ready)
  // The settled mount task owns no lease: there is no residual to fence, so
  // the pending abort must release the record instead of keeping CONFLICT.
  await pending.retired
  assert.equal(retireAttempts, 0, 'a mount without a lease starts no retirement attempt')
  const successor = owner.reserveMcp({ agent, session: agent.session, servers, stillCurrent: () => 'current' })
  await successor.ready
  successor.retire()
  await successor.retired
  owner.dispose()
})

test('an unconfirmed retirement keeps the record fenced until the real closure/absence recheck confirms', async () => {
  const agent = makeAgent('OWN2')
  const live = new Map([[agent.id, agent]])
  let verifyCalls = 0
  let retireAttempts = 0
  const verifyGate = Promise.withResolvers<void>()
  const retirementFailed = Promise.withResolvers<void>()
  const verifyStarted = Promise.withResolvers<void>()
  const { owner, disposeAgent, servers } = harness(live, {
    mount: async input => makeLease(input.agent as FakeAgent),
    retire: async lease => {
      retireAttempts += 1
      if (retireAttempts === 1) throw new AcpScopedMcpError('CLEANUP_UNCONFIRMED', 'cleanup unconfirmed', lease)
    },
    verifyTerminal: async () => {
      verifyCalls += 1
      verifyStarted.resolve()
      await verifyGate.promise
    },
    warn: () => retirementFailed.resolve(),
  })
  const first = owner.reserveMcp({ agent, session: agent.session, servers, stillCurrent: () => 'current' })
  await first.ready
  first.retire()
  let retired = false
  first.retired.then(() => { retired = true })
  await retirementFailed.promise
  assert.equal(retired, false, 'an unconfirmed cleanup is not a terminal')
  assert.throws(
    () => owner.reserveMcp({ agent, session: agent.session, servers, stillCurrent: () => 'current' }),
    (error: unknown) => error instanceof ScopedContributionError && error.code === 'CONFLICT',
  )
  // The real Agent disposal is a recheck TRIGGER, not a terminal proof: the
  // owner still requires the official closure/absence verifier to confirm.
  disposeAgent(agent)
  await verifyStarted.promise
  assert.equal(verifyCalls, 1, 'a disposed Agent triggers exactly one authoritative recheck')
  assert.equal(retired, false, 'the event alone never releases the fence')
  // A DISTINCT successor Agent/Session may share only the id string. While the
  // old record is still unconfirmed, the fresh object can acquire its own
  // record (the owner is keyed by the exact Agent object), but a second
  // acquisition for that fresh Agent is already exclusive.
  const fresh = makeAgent('OWN2')
  live.set(fresh.id, fresh)
  const freshFirst = owner.reserveMcp({
    agent: fresh, session: fresh.session, servers, stillCurrent: () => 'current',
  })
  await freshFirst.ready
  assert.throws(
    () => owner.reserveMcp({ agent: fresh, session: fresh.session, servers, stillCurrent: () => 'current' }),
    (error: unknown) => error instanceof ScopedContributionError && error.code === 'CONFLICT',
  )
  verifyGate.resolve()
  await first.retired
  assert.equal(retired, true, 'the old retired promise settles on its own verification')
  // The old terminal does not release the fresh Agent's separate record.
  assert.throws(
    () => owner.reserveMcp({ agent: fresh, session: fresh.session, servers, stillCurrent: () => 'current' }),
    (error: unknown) => error instanceof ScopedContributionError && error.code === 'CONFLICT',
  )
  freshFirst.retire()
  await freshFirst.retired
  const successor = owner.reserveMcp({ agent: fresh, session: fresh.session, servers, stillCurrent: () => 'current' })
  await successor.ready
  successor.retire()
  await successor.retired
  owner.dispose()
})

test('a rejected disposed-Agent verification stays fenced after exactly ONE check', async () => {
  const agent = makeAgent('OWN5')
  const live = new Map([[agent.id, agent]])
  let verifyCalls = 0
  let retireAttempts = 0
  const verificationFailed = Promise.withResolvers<void>()
  const { owner, disposeAgent, servers } = harness(live, {
    mount: async input => makeLease(input.agent as FakeAgent),
    retire: async () => { retireAttempts += 1 },
    verifyTerminal: async () => {
      verifyCalls += 1
      throw new AcpScopedMcpError('CLEANUP_UNCONFIRMED', 'the disposed terminal is not provable yet')
    },
    warn: () => verificationFailed.resolve(),
  })
  const first = owner.reserveMcp({ agent, session: agent.session, servers, stillCurrent: () => 'current' })
  await first.ready
  let retired = false
  first.retired.then(() => { retired = true })
  disposeAgent(agent)
  await verificationFailed.promise
  await Promise.resolve()
  assert.equal(verifyCalls, 1, 'the real Agent event performs exactly one direct verification')
  assert.equal(retireAttempts, 0, 'a dead Agent never starts a maintenance retire')
  assert.equal(retired, false, 'a rejected verification keeps the record fenced')
  assert.throws(
    () => owner.reserveMcp({ agent, session: agent.session, servers, stillCurrent: () => 'current' }),
    (error: unknown) => error instanceof ScopedContributionError && error.code === 'CONFLICT',
  )
  owner.dispose()
})

test('the shared S primitive registers the ONE ordinary same-name section and fails closed on a replaced identity', () => {
  const sections: Array<{
    readonly name: string
    readonly order: number
    readonly interpolate: boolean
    readonly text: (assembly: { readonly scope?: unknown }) => string
  }> = []
  const agent = makeAgent('OWN3', input => {
    sections.push(input)
    return () => {}
  })
  const live = new Map([[agent.id, agent]])
  const { owner } = harness(live)
  let current = true
  const handle = owner.registerSystemPromptAppend(agent, agent.session, 'literal {{kept}}', () => current)
  assert.equal(sections.length, 1)
  assert.equal(sections[0]?.name, 'pi-tui:acp-system-prompt-append')
  assert.equal(sections[0]?.order, SCOPED_SYSTEM_PROMPT_APPEND_SECTION_ORDER)
  assert.equal(sections[0]?.interpolate, false)
  assert.equal(sections[0]?.text({ scope: agent }), 'literal {{kept}}', 'literal text is preserved byte-for-byte')
  assert.equal(sections[0]?.text({ scope: {} }), '', 'a sibling scope receives nothing')
  assert.throws(
    () => owner.registerSystemPromptAppend(agent, agent.session, 'conflict', () => true),
    (error: unknown) => error instanceof ScopedSystemPromptAppendError && error.kind === 'registration-failed',
  )
  assert.equal(sections.length, 1, 'rc.2 permits same-name sections; the shared primitive must refuse the second append')
  current = false
  assert.equal(sections[0]?.text({ scope: agent }), '', 'retired generation cannot contribute')
  handle.dispose()
  const replacement = owner.registerSystemPromptAppend(agent, agent.session, 'replacement', () => true)
  assert.equal(sections.length, 2, 'the same live Agent can acquire after disposal')
  handle.dispose()
  assert.throws(
    () => owner.registerSystemPromptAppend(agent, agent.session, 'conflict', () => true),
    (error: unknown) => error instanceof ScopedSystemPromptAppendError && error.kind === 'registration-failed',
  )
  replacement.dispose()
  // The exact official disposer's change notification can throw AFTER its
  // scoped undo; the reservation is still released so a successor can attach.
  let throwNotification = true
  const throwingAgent = makeAgent('OWN3-NOTIFY', () => () => {
    if (!throwNotification) return
    throwNotification = false
    throw new Error('change notification failed after undo')
  })
  live.set(throwingAgent.id, throwingAgent)
  const throwingHandle = owner.registerSystemPromptAppend(throwingAgent, throwingAgent.session, 'first', () => true)
  assert.throws(() => { throwingHandle.dispose() }, /change notification failed after undo/u)
  const afterThrowing = owner.registerSystemPromptAppend(throwingAgent, throwingAgent.session, 'successor', () => true)
  afterThrowing.dispose()
  live.set(agent.id, makeAgent('OWN3'))
  assert.throws(
    () => owner.registerSystemPromptAppend(agent, agent.session, 'stale', () => true),
    (error: unknown) => error instanceof ScopedSystemPromptAppendError && error.kind === 'stale',
  )
  owner.dispose()
})
