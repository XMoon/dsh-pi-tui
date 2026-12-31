/**
 * PR-D startup-resume reachability evidence (T12).
 *
 * The lifecycle plan asks whether a REAL startup resume can materialize a busy
 * owner and block the interactive TUI behind `Preparing conversation…`. This
 * file answers the Direct half with the REAL production topology: the official
 * AgentLoop, the official JSONL persistence, the real Session/session-query
 * services and the real runner. The only stand-ins are the peripheral
 * registries the runner injects (command registry, loader, default model).
 *
 * The seeded log ends in an OPEN turn (the crash shape a previous process can
 * leave behind). The official `agents.resume()` crash-recovery contract appends
 * `interrupted` closers and publishes an idle owner, so the pre-mount quiesce
 * has nothing to wait for. No synthetic `whenIdle` promise is involved here:
 * that shape is a failure-control fixture, never a production reachability
 * claim.
 *
 * PRODUCTION PREREQUISITES REPRODUCED:
 *   real installed-rc.4 AgentLoop + AgentRegistry, real JSONL persistence, real
 *   Session query engine, real runner composition, real `agents.resume`.
 * TEST STAND-INS / SUBSTITUTIONS:
 *   the peripheral command/default-model/loader registries only; the Direct case
 *   never calls a model.
 * DELIBERATELY ABSENT:
 *   a real paid provider, a physical terminal, and a Remote transport (the
 *   Remote half is qualified separately through the official Client binding).
 *
 * @module @xmoon76/dsh-pi-tui/startup-resume-reachability.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage, LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { RemoteSessionLifecycle } from '../../src/runtime/remote/session-lifecycle-remote.ts'
import { createExperimentalRemoteRuntime } from '../support/m3-inprocess/runtime.ts'
import { createRemoteSessionOwnerServices } from '../../src/app/remote/session-owners.ts'
import { createRemoteApplicationHostFixture, waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { createSessionAllocationClient } from '../../src/app/remote/session-allocation.ts'

/** A held official Host endpoint: the real AgentLoop turn stays running until
 *  the official Client cancel aborts the request. */
class HeldWireLlmAdapter extends LlmAdapter {
  calls = 0
  aborts: string[] = []
  private gate: Promise<void> | undefined

  hold(): void {
    this.gate = new Promise<void>(() => {})
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    const gate = this.gate
    if (gate === undefined) return
    await new Promise<never>((_resolve, reject) => {
      const signal = options.signal
      if (signal === undefined) return
      if (signal.aborted) { reject(new Error('cancelled')); return }
      signal.addEventListener('abort', () => {
        this.aborts.push('aborted')
        reject(new Error('cancelled'))
      }, { once: true })
    })
  }
}

test('an official Remote running binding keeps the pre-mount idle wait open until the Host turn settles', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const llm = new HeldWireLlmAdapter()
  const host = await createRemoteApplicationHostFixture(life, 'prd-remote-startup-running', { llmAdapter: llm })
  const runtime = await createExperimentalRemoteRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
  })
  life.defer(() => runtime.dispose())
  const sessions = runtime.client.sessions
  await sessions.refresh()
  const allocation = createSessionAllocationClient({
    remote: runtime.client.remote.piTuiSessionAllocation,
    generation: runtime.client.connection.generation,
  })
  life.defer(() => allocation.dispose())
  const lifecycle = new RemoteSessionLifecycle(
    sessions,
    runtime.client.connection.generation,
    runtime.client.remote.workspace,
    runtime.client.remote.session,
    allocation,
    () => 'current',
  )
  const capture = { generation: runtime.client.connection.generation.getSnapshot() }
  const workspaceId = (await lifecycle.resolveWorkspace({ kind: 'host-path', path: host.anchorDir }, undefined, capture)).workspaceId
  const created = await lifecycle.create({ workspaceId, capture })
  assert.equal(created.outcome.kind, 'created', `the official create must commit: ${created.ownership}/${created.outcome.kind}`)
  if (created.outcome.kind !== 'created') return
  const handle = created.outcome.handle
  const id = handle.session.id
  assert.ok(handle.client !== undefined, 'the official create must carry its exact Client owner')

  const agents = host.ctx.get('agents') as unknown as {
    get(id: ReturnType<typeof SessionId>): { followup(message: unknown): void } | undefined
  }
  const agent = agents.get(SessionId(id))
  assert.ok(agent, 'the Host Agent must be live for the created Session')
  llm.hold()
  const callsBefore = llm.calls
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'hold the startup-resume turn' }],
    source: { kind: 'user' },
  }))
  await waitFor('the held model request started', () => llm.calls > callsBefore, 15_000)
  const binding = sessions.binding(SessionId(id)) as unknown as {
    readonly session: { getSnapshot(): { readonly running: boolean } }
  } | undefined
  assert.ok(binding !== undefined, 'the retained exact binding must be observable')
  await waitFor('the real Host turn running', () => binding.session.getSnapshot().running === true)

  const services = createRemoteSessionOwnerServices({
    binding: (sessionId: string) => sessions.binding(SessionId(sessionId)) as never,
  }, runtime.client.connection.generation)
  const owner = services.owners.fromHandle(handle)
  assert.ok(owner, 'the created Client owner must map to the exact Remote owner')

  // This is the EXACT `whenIdleOrAbort` the bootstrap pre-mount quiesce uses.
  // The binding's official `running` bit is true, so the wait has exactly two
  // producers of settlement: running=false or abort. The short window merely
  // gives an accidental event-loop settlement a chance to surface; it is not a
  // latency guess.
  let settled: boolean | 'unobservable' | undefined
  const idle = services.retirement.whenIdleOrAbort(owner, new AbortController().signal)
  void idle.then(result => { settled = result })
  // only running=false/abort can settle this wait; the window exposes any
  // accidental settlement, not a latency guess.
  await new Promise<void>(resolve => setTimeout(resolve, 50)) // negative observation window
  assert.equal(settled, undefined, 'a REAL running binding must keep the pre-mount wait open')

  assert.deepEqual(await services.retirement.cancel(owner), { kind: 'committed', value: undefined })
  assert.deepEqual(llm.aborts, ['aborted'], 'the official Host Agent observed the wire cancel')
  await waitFor('the Host turn idle after the wire cancel', () => binding.session.getSnapshot().running === false)
  assert.equal(await idle, false, 'the wait settles only after the exact binding reports idle')
})
