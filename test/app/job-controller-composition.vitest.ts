/** Direct observation and Stop against the official non-consuming JobController and registry. */

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { fakeAgentModel } from '../support/agent-model-double.ts'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MemorySessionDataService, unsupportedInbox } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import JobController from '@deepseek-ai/dsh-api-job-controller'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { JobHandle, JobOutcome } from '@deepseek-ai/dsh-jobs'
import { DirectJobObservationPort } from '../../src/runtime/direct/job-observation-direct.ts'
import type { JobObservedSnapshot } from '../../src/runtime/job-observation-port.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { bareSession } from '../support/bare-session.ts'

const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })

test('independent Direct observers leave the model cursor intact and converge on the real Stop', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  // DSH 0.2.2: AgentRegistry injects `sessionProjections` (it registers the
  // turn-boundary projection in its own init), so the registry must be mounted
  // for the `agents` service to activate.
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalJobRegistry)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(JobController, {})
  ctx.jobs.attachController('job-controller-composition-test')

  // Register a live agent for the observing session (the registry fences reads
  // by owning session, so a real caller identity must exist).
  const scopeFiber = ctx.plugin(() => {})
  life.defer(() => scopeFiber.dispose())
  const id = SessionId('job-composition-session')
  const agent: Agent = {
    id,
    options: {},
    session: bareSession(id),
    // DSH 0.2.2: the Agent owns its model selection (`AgentModel`); these
    // options name no route, so the read answers undefined exactly like the
    // production AgentModel would.
    model: fakeAgentModel(undefined, {}),
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx: scopeFiber.ctx,
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel: () => {},
    runMaintenance: (task: (signal: AbortSignal) => unknown) => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  } as unknown as Agent
  await ctx.agents.register(agent)

  // One real running job owned by that session.
  let handle!: JobHandle
  let settle!: (outcome: JobOutcome) => void
  const jobId = ctx.jobs.start({
    kind: 'bash',
    label: 'composition probe',
    owner: id,
    run: (job) => {
      handle = job
      return {
        cancel: () => settle({ status: 'killed' }),
        done: new Promise<JobOutcome>((resolve) => { settle = resolve }),
      }
    },
  })
  handle.append('retained line one\n')
  handle.append('retained line two\n')
  life.defer(() => { settle({ status: 'killed' }) })

  const port = new DirectJobObservationPort(ctx as never, diag)
  const seen: JobObservedSnapshot[] = []
  const close = port.open('job-composition-session', String(jobId), snapshot => seen.push(snapshot))
  life.defer(close)
  const second: JobObservedSnapshot[] = []
  const closeSecond = port.open(String(id), String(jobId), snapshot => second.push(snapshot))
  life.defer(closeSecond)
  const expected = {
    jobId: String(jobId), kind: 'bash', label: 'composition probe', status: 'running',
    text: 'retained line one\nretained line two\n', gapBefore: false, settled: false,
  }
  await vi.waitFor(() => {
    assert.deepEqual(seen.at(-1), expected)
    assert.deepEqual(second.at(-1), expected)
  })
  close()
  const closedSnapshot = seen.at(-1)
  handle.append('live output\n')
  await vi.waitFor(() => assert.equal(second.at(-1)?.text, expected.text + 'live output\n'))
  assert.equal(seen.at(-1), closedSnapshot, 'closing one observer does not close the other')

  // The observer read only the retained ring: the model-facing consuming read
  // is untouched and still hands out every byte.
  const modelRead = ctx.jobs.read(jobId, id)
  assert.equal(modelRead.chunks.map(chunk => chunk.text).join(''), expected.text + 'live output\n',
    'the model cursor is unchanged by the TUI observation')

  assert.deepEqual(await port.stop(String(id), String(jobId)), { kind: 'requested' })
  await vi.waitFor(() => assert.deepEqual(second.at(-1), {
    ...expected, status: 'killed', detail: 'cancelled by the user',
    text: expected.text + 'live output\n', settled: true,
  }))
  assert.deepEqual(await port.stop(String(id), String(jobId)), { kind: 'already-finished' })
  assert.deepEqual(await port.stop(String(id), 'missing-job'), { kind: 'not-found' })
})
