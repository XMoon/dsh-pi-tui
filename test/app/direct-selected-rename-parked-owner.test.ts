/** D2B evidence under the accepted v1.1 amendment: the REAL Direct runtime
 *  parked-owner pool (not a fake Map/Agent) feeds the selected-title adapter,
 *  and the official title service is the sink. A real AgentHandle is obtained
 *  from the Host agents service and parked through the existing owner
 *  retirement/lifecycle owner operation. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createDirectApplicationRuntime, type DirectApplicationRuntime } from '../../src/app/direct/runtime.ts'
import type { SelectedSessionTitleAdmission } from '../../src/runtime/selected-session-title-port.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createDirectTspFixture, DIRECT_TSP_MODEL, DIRECT_TSP_PROVIDER, waitFor } from '../support/direct-tsp-fixture.ts'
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

test('D2B real parked owner feeds the selected-title adapter and the official title sink', async (t) => {
  const life = testLifecycle(t)
  const fixture = await createDirectTspFixture(life, {
    startup: { sessionId: 'd2b-current' },
    persistedBlankSession: { id: 'd2b-current' },
    persistedBlankSessions: [{ id: 'd2b-parked' }, { id: 'd2b-foreign' }],
    officialServices: { sessionTitle: true },
  })
  const ctx = fixture.ctx as unknown as { get(name: string): unknown }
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
  const persistence = ctx.get('sessionPersistence') as unknown as {
    open(id: never, access: 'read'): Promise<{ read(): Promise<{ events: readonly { type: string; data?: unknown }[] }>; close(): Promise<void> }>
  }
  await waitFor('the real Direct app owns its startup Session', () => fixture.pane.output.text().includes('dock.composer'))
  const diag = createDiag({ stderrLevel: 'off' })
  const parkedId = 'd2b-parked'
  const foreignId = 'd2b-foreign'
  let runtime: DirectApplicationRuntime | undefined
  let parkedHandle: AgentHandle | undefined
  let foreignHandle: AgentHandle | undefined
  let parkedOwner: ReturnType<DirectApplicationRuntime['owners']['fromHandle']> | undefined
  let parkedSessionHandle: SessionHandle | undefined
  let parkedRetired = false
  let parkedDisposeCalls = 0
  let restoreResume: (() => void) | undefined
  try {
    runtime = createDirectApplicationRuntime({
      ctx: ctx as never,
      diag,
      tuiSettings: undefined,
      sessionCwd: () => fixture.workRoot,
      waitForRelease: async () => {},
      currentOwner: () => undefined,
      isLifecycleAborted: () => false,
      archiveEligibility: () => 'current',
      compose: (async () => { throw new Error('composition is not used by the parked-owner adapter evidence') }) as never,
      getViewedQueueAgent: () => undefined,
    })
    const parkedAgentHandle = await agents.resume({
      resumeSessionId: SessionId(parkedId),
      agentOptions: { provider: DIRECT_TSP_PROVIDER, model: DIRECT_TSP_MODEL },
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
    parkedSessionHandle = {
      session: { id: parkedId },
      direct: { agent: parkedAgentHandle.agent, ownerHandle: parkedAgentHandle },
    }
    parkedOwner = runtime.owners.fromHandle(parkedSessionHandle)
    assert.ok(parkedOwner, 'the real AgentHandle becomes an owner through the production registry')
    runtime.retirement.park(parkedOwner)
    assert.equal(runtime.borrowedAgentFor(parkedId), parkedAgentHandle.agent,
      'the parked pool exposes the exact real Agent')
    assert.equal(runtime.hasParkedOwners(), true)

    const foreignAgentHandle = await agents.resume({
      resumeSessionId: SessionId(foreignId),
      agentOptions: { provider: DIRECT_TSP_PROVIDER, model: DIRECT_TSP_MODEL },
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
    assert.equal(runtime.borrowedAgentFor(parkedId), parkedAgent, 'admission does not claim or replace the owner')
    const outcome = await adapter.renameNonCurrent(
      { sessionId: parkedId, title: '  parked   owner title\t', formatStatus: 'current' },
      admission.authority,
    )
    assert.equal(outcome.kind, 'committed')
    assert.equal((outcome as { readonly title?: string }).title, 'parked owner title')
    assert.equal(runtime.borrowedAgentFor(parkedId), parkedAgent,
      'the selected borrow left the same parked Agent in the real pool')
    assert.equal(runtime.hasParkedOwners(), true, 'the selected borrow does not claim the parked owner')
    assert.equal(parkedDisposeCalls, 0, 'the selected borrow does not dispose the parked owner')
    assert.equal(agents.get(parkedId), parkedAgent, 'the exact Host Agent identity is unchanged')
    assert.equal(resumeCalls, 0, 'the selected borrow never reacquires an Agent')

    await sessions.flush(parkedAgent.session)
    const handle = await persistence.open(parkedId as never, 'read')
    let events: readonly { type: string; data?: unknown }[] = []
    try { events = (await handle.read()).events } finally { await handle.close() }
    const durableTitles = events.filter(event => event.type === 'session/title'
      && (event.data as { source?: { kind?: string } }).source?.kind === 'user')
    assert.equal((durableTitles.at(-1)?.data as { title?: string } | undefined)?.title, 'parked owner title',
      'the official title sink committed the normalized user title')

    // The real lifecycle claim consumes the same parked owner. It must not
    // call agents.resume again or create a second writer.
    const open = await runtime.backend.sessionLifecycle.open({ sessionId: parkedId })
    assert.equal(open.outcome.kind, 'opened')
    if (open.outcome.kind !== 'opened') assert.fail('the parked owner was not claimable')
    assert.deepEqual(open.outcome.handle.direct, { agent: parkedAgent, ownerHandle: parkedAgentHandle },
      'normal Open claims the SAME real AgentHandle')
    assert.equal(resumeCalls, 0, 'normal Open never reacquires the Host Agent')
    assert.equal(parkedDisposeCalls, 0, 'normal Open does not dispose the claimed handle')
    assert.equal(runtime.hasParkedOwners(), false, 'the claim consumes the one parked owner')
    await runtime.retirement.retire(parkedOwner, 'shutdown')
    parkedOwner = undefined
    parkedRetired = true
    assert.equal(parkedDisposeCalls, 1, 'the lifecycle retirement disposes the SAME handle exactly once')

    // The negative control is a REAL Host Agent that was never handed to this
    // application's owner pool: it is not borrowable and never reaches the sink.
    assert.equal(runtime.borrowedAgentFor(foreignId), undefined)
    assert.deepEqual(adapter.admitNonCurrent({ sessionId: foreignId, formatStatus: 'current' }),
      { kind: 'open-required', message: 'Open this session before renaming (Direct mode)' })
    assert.equal(await adapter.renameNonCurrent(
      { sessionId: foreignId, title: 'must not write', formatStatus: 'current' },
      admission.authority,
    ).then(result => result.kind), 'stale', 'a foreign Agent cannot reuse another owner authority')
  } finally {
    if (runtime !== undefined && parkedOwner !== undefined) {
      await runtime.retirement.retire(parkedOwner, 'shutdown')
      parkedRetired = true
    }
    if (parkedHandle !== undefined && !parkedRetired) await parkedHandle.dispose()
    if (foreignHandle !== undefined) await foreignHandle.dispose()
    restoreResume?.()
    diag.dispose()
    // bounded fixture teardown window owned by the real Direct fixture
    await fixture.settle()
  }
})
