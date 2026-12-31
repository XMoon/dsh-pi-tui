import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
/**
 * The production split application stage borrows the caller's official Client
 * Domains and UI. An in-process Host/Gateway carrier supplies the actual
 * generated namespaces; this is not installed-process or kernel evidence.
 * No second Host graph is assembled by the application under test.
 */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { symbols } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { PI_TUI_EXTENSIONS_SERVICE } from '../../src/extensions.ts'
import { createRemoteApplicationRuntimeFromClient } from '../../src/app/remote/application-runtime.ts'
import { createRemoteClientUiRuntime } from '../../src/app/remote/client-ui-runtime.ts'
import { createSessionAllocationClient } from '../../src/app/remote/session-allocation.ts'
import { createExperimentalRemoteRuntime } from '../support/m3-inprocess/runtime.ts'
import { capturedTestSelfIdentity } from '../support/session-allocation-stub.ts'
import {
  createRemoteApplicationHostFixture,
  testLifecycle,
  waitFor,
} from '../support/remote-application-fixture.ts'

const SESSION = SessionId('application-owner-session')

function unwrapService(value: unknown): unknown {
  const original = (value as Record<symbol, unknown>)[symbols.original]
  return original ?? value
}

/** Borrow the real official in-process wire as the external carrier, rather
 * than exercise the retired test-only application aggregate. */
async function mountApplication(t: TestContext) {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'application-owner-preset')
  await createLiveSession(host.ctx, { id: SESSION, meta: { cwd: host.anchorDir } })
  const wire = await createExperimentalRemoteRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
  })
  life.defer(() => wire.dispose())
  const domains = wire.client
  const allocation = createSessionAllocationClient({
    remote: domains.remote.piTuiSessionAllocation,
    generation: domains.connection.generation,
    identity: capturedTestSelfIdentity(),
  })
  life.defer(() => allocation.dispose())
  const clientUi = await createRemoteClientUiRuntime({ context: domains.context, startup: {} })
  life.defer(() => clientUi.dispose())
  const runtime = await createRemoteApplicationRuntimeFromClient({
    domains,
    clientUi,
    allocation,
    fetch: wire.host.carrier.fetch,
    // Controlled authenticated-Host dialect input: the application must
    // preserve it even on this POSIX test runner.
    hostShellPathLiteralDialect: 'powershell',
    archiveEligibility: () => 'current',
  })
  life.defer(() => runtime.selected.disposeTransport())
  return { host, domains, runtime, clientUi }
}

test('the assembled application retires its exact Session owner and adapters without retiring the Client root', async t => {
  const { host, domains, runtime, clientUi } = await mountApplication(t)
  const { selected } = runtime
  assert.equal(selected.kind, 'remote')
  assert.equal(selected.backend.kind, 'remote')
  assert.equal(selected.backend.hostShellCompletion.pathLiteralDialect, 'powershell')
  assert.equal(unwrapService(runtime.extensionService), unwrapService(clientUi.extensionService))
  assert.equal(unwrapService(runtime.extensionService),
    unwrapService(domains.context.get(PI_TUI_EXTENSIONS_SERVICE)))

  const generation = domains.connection.generation.getSnapshot()
  assert.ok(generation !== undefined)
  assert.ok(domains.sessions.list.getSnapshot().ids.includes(SESSION))
  const reference = domains.sessions.retain(SESSION, { source: 'controllerOperation' })
  await reference.ready
  const handle = {
    session: { id: SESSION },
    client: { bindingIdentity: reference.binding, release: () => reference.release() },
  }
  const owner = selected.owners.fromHandle(handle as never)
  assert.ok(owner !== undefined)
  assert.equal(selected.owners.sessionId(owner), SESSION)
  assert.equal(selected.owners.fromHandle(handle as never), owner)
  assert.deepEqual((await selected.retirement.retire(owner, 'shutdown')).failures, [])
  await waitFor('the exact retained Session reference to be released', () =>
    domains.sessions.retainInfo(SESSION).getSnapshot().referenceCount === 0)
  assert.deepEqual((await selected.retirement.retire(owner, 'shutdown')).failures, [])

  await selected.disposeTransport()
  await selected.disposeTransport()
  assert.equal(domains.connection.generation.getSnapshot(), generation)
  assert.equal(unwrapService(domains.context.get(PI_TUI_EXTENSIONS_SERVICE)),
    unwrapService(clientUi.extensionService), 'the application does not own the Client UI subtree')
  // A new authoritative Host observation, not just a cached ready/list bit.
  const after = SessionId('application-root-after-disposal')
  await createLiveSession(host.ctx, { id: after, meta: { cwd: host.anchorDir } })
  await waitFor('the same Client root observes a fresh Host Session after adapter disposal', () =>
    domains.sessions.list.getSnapshot().ids.includes(after))
  assert.equal(domains.connection.generation.getSnapshot(), generation)
})

test('adapter cleanup continues after a disposal failure and preserves the original error without disposing the borrowed root', async t => {
  const { domains, runtime, clientUi } = await mountApplication(t)
  const generation = domains.connection.generation.getSnapshot()
  const config = runtime.selected.backend.config as unknown as { dispose(): void }
  const interaction = runtime.selected.backend.interaction as unknown as { dispose(): void }
  const disposeTask = runtime.presentation.task.dispose.bind(runtime.presentation.task)
  const disposeConfig = config.dispose.bind(config)
  const disposeInteraction = interaction.dispose.bind(interaction)
  const steps: string[] = []
  const induced = new Error('configuration adapter disposal failed')
  // Transparent observation of real adapter releases. Inject the failure
  // after the actual config cleanup; later semantic cleanup must still run.
  runtime.presentation.task.dispose = () => {
    disposeTask()
    steps.push('task')
  }
  config.dispose = () => {
    disposeConfig()
    steps.push('config')
    throw induced
  }
  interaction.dispose = () => {
    disposeInteraction()
    steps.push('interaction')
  }

  await assert.rejects(runtime.selected.disposeTransport(), error => error === induced)
  assert.deepEqual(steps, ['task', 'config', 'interaction'])
  assert.equal(domains.connection.generation.getSnapshot(), generation)
  assert.equal(unwrapService(domains.context.get(PI_TUI_EXTENSIONS_SERVICE)),
    unwrapService(clientUi.extensionService))
  await runtime.selected.disposeTransport()
  assert.deepEqual(steps, ['task', 'config', 'interaction'], 'a later release does not dispose adapters twice')
})
