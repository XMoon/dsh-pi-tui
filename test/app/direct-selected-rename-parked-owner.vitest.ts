/** SB-4B v1.1 ADD/REDUCE evidence: one isolated real Host composition plus one
 *  real Direct runtime. A real Host AgentHandle is parked through the existing
 *  production owner registry/retirement, then the actual selected-title adapter
 *  writes through the official title service. No TUI runner or second Direct
 *  runtime is mounted; no fake Map/Agent constructs ownership. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import { createDirectApplicationRuntime, type DirectApplicationRuntime } from '../../src/app/direct/runtime.ts'
import type { SelectedSessionTitleAdmission } from '../../src/runtime/selected-session-title-port.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createRemoteApplicationHostFixture } from '../support/remote-application-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

type Agent = { readonly session: { readonly id: string }; readonly status: string }
type AgentHandle = { readonly agent: Agent; dispose(): Promise<void> }
type SessionHandle = {
  readonly session: { readonly id: string }
  readonly direct: { readonly agent: Agent; readonly ownerHandle: AgentHandle }
}

function editable(admission: SelectedSessionTitleAdmission): Extract<SelectedSessionTitleAdmission, { kind: 'editable' }> {
  assert.equal(admission.kind, 'editable')
  if (admission.kind !== 'editable') assert.fail('admission is not editable')
  return admission
}

test('Direct selected title writes borrow the real parked and current owner without reacquisition', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'sb4b-parked-owner')
  const ctx = host.ctx as unknown as { get(name: string): unknown }
  const persistence = ctx.get('sessionPersistence') as unknown as {
    create(header: unknown): Promise<{ flush(): Promise<void>; close(): Promise<void> }>
    open(id: never, access: 'read'): Promise<{ read(): Promise<{ events: readonly { type: string; data?: unknown }[] }>; close(): Promise<void> }>
  }
  const agents = ctx.get('agents') as unknown as {
    get(id: string): Agent | undefined
    resume(options: {
      resumeSessionId: ReturnType<typeof SessionId>
      agentOptions: { readonly provider: string; readonly model: string }
      setup: () => Promise<void> | void
    }): Promise<AgentHandle>
  }
  const sessions = ctx.get('sessions') as unknown as {
    get(id: string): { readonly id: string } | undefined
    flush(session: unknown): Promise<void>
  }
  const parkedId = 'sb4b-parked'
  const foreignId = 'sb4b-foreign'
  for (const id of [parkedId, foreignId]) {
    const handle = await persistence.create({
      id: SessionId(id),
      cwd: host.anchorDir,
      createdAt: Date.now(),
      version: SESSION_FORMAT_VERSION,
      isSeeded: false,
      delegationDepth: 0,
    })
    await handle.flush()
    await handle.close()
  }
  await host.ctx.plugin(SessionTitleService as never, {
    fallbackMaxWords: 5,
    fallbackMaxBytes: 40,
    maxTitleBytes: 80,
  } as never)
  const diag = createDiag({ stderrLevel: 'off' })
  let runtime: DirectApplicationRuntime | undefined
  let currentOwner: ReturnType<DirectApplicationRuntime['owners']['fromHandle']> | undefined
  let parkedHandle: AgentHandle | undefined
  let foreignHandle: AgentHandle | undefined
  let parkedOwner: ReturnType<DirectApplicationRuntime['owners']['fromHandle']> | undefined
  let parkedRetired = false
  let parkedDisposeCalls = 0
  let restoreResume: (() => void) | undefined
  try {
    runtime = createDirectApplicationRuntime({
      ctx: host.ctx as never,
      diag,
      tuiSettings: undefined,
      sessionCwd: () => host.workRoot,
      waitForRelease: async () => {},
      currentOwner: () => currentOwner,
      isLifecycleAborted: () => false,
      archiveEligibility: () => 'current',
      compose: (async () => { throw new Error('composition is not used by the parked-owner evidence') }) as never,
      getViewedQueueAgent: () => undefined,
    })
    const parkedAgentHandle = await agents.resume({
      resumeSessionId: SessionId(parkedId),
      agentOptions: { provider: 'smoke', model: 'smoke' },
      setup: () => {},
    })
    parkedHandle = parkedAgentHandle
    const realDispose = parkedAgentHandle.dispose.bind(parkedAgentHandle)
    ;(parkedAgentHandle as { dispose: () => Promise<void> }).dispose = async () => {
      parkedDisposeCalls += 1
      await realDispose()
    }
    const session = sessions.get(parkedId)
    assert.ok(session, 'the Host has the real persisted parked Session')
    parkedOwner = runtime.owners.fromHandle({
      session: { id: parkedId },
      direct: { agent: parkedAgentHandle.agent, ownerHandle: parkedAgentHandle },
    })
    assert.ok(parkedOwner, 'the real AgentHandle becomes an owner through the production registry')
    runtime.retirement.park(parkedOwner)
    assert.equal(runtime.hasParkedOwners(), true)

    const foreignAgentHandle = await agents.resume({
      resumeSessionId: SessionId(foreignId),
      agentOptions: { provider: 'smoke', model: 'smoke' },
      setup: () => {},
    })
    foreignHandle = foreignAgentHandle
    const parkedAgent = parkedAgentHandle.agent
    let resumeCalls = 0
    const agentsService = ctx.get('agents') as { resume: typeof agents.resume }
    const realResume = agentsService.resume.bind(agentsService)
    agentsService.resume = (async (...args: Parameters<typeof agents.resume>) => {
      resumeCalls += 1
      return realResume(...args)
    }) as typeof agents.resume
    restoreResume = () => { agentsService.resume = realResume }
    const adapter = runtime.backend.selectedSessionTitle
    assert.ok(adapter, 'the real Direct backend exposes its production selected-title adapter')
    const admission = editable(adapter.admitNonCurrent({ sessionId: parkedId, formatStatus: 'current' }))
    assert.equal(runtime.hasParkedOwners(), true, 'admission does not claim the parked owner')
    const outcome = await adapter.renameNonCurrent(
      { sessionId: parkedId, title: '  parked   owner title\t', formatStatus: 'current' },
      admission.authority,
    )
    assert.equal(outcome.kind, 'committed')
    assert.equal((outcome as { readonly title?: string }).title, 'parked owner title')
    assert.equal(runtime.hasParkedOwners(), true, 'the selected borrow leaves the parked owner in the real pool')
    assert.equal(parkedDisposeCalls, 0, 'the selected borrow does not dispose the parked AgentHandle')
    assert.equal(agents.get(parkedId), parkedAgent, 'the exact Host Agent identity is unchanged')
    assert.equal(sessions.get(parkedId), parkedAgent.session, 'the exact Host Session identity is unchanged')
    assert.equal(resumeCalls, 0, 'the selected borrow never reacquires an Agent')

    await sessions.flush(parkedAgent.session)
    const handle = await persistence.open(parkedId as never, 'read')
    let events: readonly { type: string; data?: unknown }[] = []
    try { events = (await handle.read()).events } finally { await handle.close() }
    const durableTitles = events.filter(event => event.type === 'session/title'
      && (event.data as { source?: { kind?: string } }).source?.kind === 'user')
    assert.equal(durableTitles.length, 1, 'exactly one durable user title is appended')
    assert.equal((durableTitles[0]?.data as { title?: string } | undefined)?.title, 'parked owner title',
      'the official title sink committed the normalized user title')

    // The existing lifecycle open claims the SAME real owner/handle; it must
    // not acquire an Agent again or dispose the borrowed handle.
    const open = await runtime.backend.sessionLifecycle.open({ sessionId: parkedId })
    assert.equal(open.outcome.kind, 'opened')
    if (open.outcome.kind !== 'opened') assert.fail('the parked owner was not claimable')
    assert.equal(open.outcome.handle.direct?.agent, parkedAgent,
      'normal Open claims the SAME real Agent by reference')
    assert.equal(open.outcome.handle.direct?.ownerHandle, parkedAgentHandle,
      'normal Open claims the SAME real AgentHandle by reference')
    assert.equal(resumeCalls, 0, 'normal Open never reacquires the Host Agent')
    assert.equal(parkedDisposeCalls, 0, 'normal Open does not dispose the claimed handle')
    assert.equal(runtime.hasParkedOwners(), false, 'the claim consumes the one parked owner')
    currentOwner = parkedOwner
    const currentAdmission = editable(adapter.admitCurrent(parkedId))
    assert.equal((await adapter.renameCurrent(parkedId, '  current title  ', currentAdmission.authority)).kind, 'committed')
    await sessions.flush(parkedAgent.session)
    const currentRead = await persistence.open(parkedId as never, 'read')
    try {
      const titles = (await currentRead.read()).events.filter(event => event.type === 'session/title'
        && (event.data as { source?: { kind?: string } }).source?.kind === 'user')
      assert.deepEqual(titles.map(event => (event.data as { title?: string }).title),
        ['parked owner title', 'current title'])
    } finally { await currentRead.close() }
    assert.equal(resumeCalls, 0)
    assert.equal(parkedDisposeCalls, 0)
    currentOwner = undefined
    await runtime.retirement.retire(parkedOwner, 'shutdown')
    parkedOwner = undefined
    parkedRetired = true
    assert.equal(parkedDisposeCalls, 1, 'the lifecycle retirement disposes the SAME handle exactly once')

    // A real foreign Host Agent that was never handed to this application's
    // owner pool is not borrowable and never reaches the official sink.
    assert.deepEqual(adapter.admitNonCurrent({ sessionId: foreignId, formatStatus: 'current' }),
      { kind: 'open-required', message: 'Open this session before renaming (Direct mode)' })
    const foreignEvents = await persistence.open(foreignId as never, 'read')
    let foreignSessionEvents: readonly { type: string; data?: unknown }[] = []
    try { foreignSessionEvents = (await foreignEvents.read()).events } finally { await foreignEvents.close() }
    assert.equal(foreignSessionEvents.filter(event => event.type === 'session/title').length, 0,
      'a foreign live Agent gets no title write')
  } finally {
    if (runtime !== undefined && parkedOwner !== undefined) {
      await runtime.retirement.retire(parkedOwner, 'shutdown')
      parkedRetired = true
    }
    if (parkedHandle !== undefined && !parkedRetired) await parkedHandle.dispose()
    if (foreignHandle !== undefined) await foreignHandle.dispose()
    restoreResume?.()
    diag.dispose()
  }
})
