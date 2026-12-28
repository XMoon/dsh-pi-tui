import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { test } from 'vitest'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  NativeReadFailure,
  NativeReadResult,
  NativeWorkspaceEnvironmentResource,
  NativeWorkspaceSummary,
} from '../../src/app/remote-process/native-client.ts'
import {
  checkNativeWorkspaceEnvironmentResources,
  readNativeWorkspaceBaseline,
  updateNativeWorkspaceEnvironment,
  workspaceCreateResultOf,
  type NativeWorkspaceCheckReadAdmission,
  type NativeWorkspaceEnvironmentCheckDeps,
  type NativeWorkspaceEnvironmentCheckOutcome,
  type NativeWorkspaceEnvironmentUpdateSource,
} from '../../src/app/remote-process/native-client-workspace.ts'
import {
  remoteFailureCode,
  remoteFailureMessage,
} from '../../src/runtime/remote/write-failure.ts'
import { isRemoteBusinessRefusalCode } from '../../src/runtime/write-outcome.ts'
import { createRemoteClientRuntime, type RemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteApplicationHostFixture, testLifecycle } from '../support/remote-application-fixture.ts'

function readFailure(error: unknown, officialMessage: boolean): NativeReadFailure {
  const code = remoteFailureCode(error)
  const business = isRemoteBusinessRefusalCode(code)
  const failure = {
    code: code !== undefined && (business || code.startsWith('gateway/')) ? code : 'NATIVE_READ_UNAVAILABLE',
    message: officialMessage ? remoteFailureMessage(error) : 'The authoritative read is unavailable.',
  }
  return business ? { kind: 'rejected', ...failure } : { kind: 'unavailable', ...failure }
}

function createCheckDeps(
  client: RemoteClientRuntime,
  lifetime: AbortController,
): NativeWorkspaceEnvironmentCheckDeps {
  const workspace = client.remote.workspace
  return {
    admitRootRead(signal) {
      if (lifetime.signal.aborted) {
        return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      }
      if (signal?.aborted === true) {
        return {
          kind: 'not-dispatched',
          code: 'NATIVE_READ_NOT_DISPATCHED',
          message: 'The read was cancelled before dispatch.',
        }
      }
      const generation = client.connection.generation.getSnapshot()
      if (generation === undefined) {
        return {
          kind: 'unavailable',
          code: 'NATIVE_DISCONNECTED',
          message: 'No authenticated Host generation is current.',
        }
      }
      const invalidation = new AbortController()
      const unsubscribe = client.connection.generation.subscribe(() => {
        if (!Object.is(generation, client.connection.generation.getSnapshot())) {
          invalidation.abort(new Error('native-client: read generation changed'))
        }
      })
      const combined = signal === undefined
        ? AbortSignal.any([lifetime.signal, invalidation.signal])
        : AbortSignal.any([lifetime.signal, signal, invalidation.signal])
      return {
        generation,
        signal: combined,
        callerAborted: () => signal?.aborted === true,
        release: unsubscribe,
      }
    },
    async awaitRootRead<T>(
      _admission: NativeWorkspaceCheckReadAdmission,
      call: () => Promise<RemoteResult<T>>,
    ): Promise<NativeWorkspaceEnvironmentCheckOutcome<T>> {
      try {
        return await call()
      } catch (error) {
        return readFailure(error, false)
      }
    },
    rootReadCandidate<T, U>(
      outcome: NativeWorkspaceEnvironmentCheckOutcome<T>,
      map: (value: T) => U,
    ): NativeReadResult<U> {
      if ('kind' in outcome) return outcome
      if (!outcome.ok) return readFailure(outcome.error, true)
      try {
        return { kind: 'ok', value: map(outcome.value) }
      } catch {
        return {
          kind: 'unavailable',
          code: 'NATIVE_INVALID_RESPONSE',
          message: 'The official service returned an unusable response.',
        }
      }
    },
    finalizeRootRead<T>(
      admission: NativeWorkspaceCheckReadAdmission,
      candidate: NativeReadResult<T>,
    ): NativeReadResult<T> {
      if (lifetime.signal.aborted) {
        return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      }
      if (!Object.is(admission.generation, client.connection.generation.getSnapshot())) {
        return {
          kind: 'stale',
          code: 'NATIVE_GENERATION_STALE',
          message: 'The result belongs to a replaced Connection generation.',
        }
      }
      if (admission.callerAborted()) {
        return {
          kind: 'unavailable',
          code: 'NATIVE_READ_CANCELLED',
          message: 'The read was cancelled by the caller.',
        }
      }
      return candidate
    },
    hasCheckResources: () => typeof workspace.checkResources === 'function',
    checkResources: request => workspace.checkResources(request),
  }
}

async function readWorkspaceRow(
  client: RemoteClientRuntime,
  lifetime: AbortController,
  workspaceId: string,
): Promise<NativeWorkspaceSummary> {
  const result = await readNativeWorkspaceBaseline({
    follow: signal => client.remote.workspace.follow(signal),
    generation: client.connection.generation,
    lifetime: lifetime.signal,
    isClosed: () => lifetime.signal.aborted,
  }, error => ({
    kind: 'unavailable',
    code: 'TEST_READ_FAILURE',
    message: String(error),
  }))
  assert.equal(result.kind, 'ok', JSON.stringify(result))
  if (result.kind !== 'ok') throw new Error('unreachable')
  const row = result.value.items.find(item => item.workspaceId === workspaceId)
  assert.ok(row !== undefined, 'the created workspace appears in the official baseline')
  return row
}

test('the real Host workspace environment wire projects metadata, checks resources and commits a replacement', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'native-client-workspace-environment-wire')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  const lifetime = new AbortController()
  life.defer(() => lifetime.abort())

  const workspaceDir = realpathSync(life.tempDir('native-ws-env-workspace-'))
  const extraA = realpathSync(life.tempDir('native-ws-env-extra-a-'))
  const extraB = realpathSync(life.tempDir('native-ws-env-extra-b-'))
  const missingDir = join(workspaceDir, 'missing-dir')
  assert.notEqual(workspaceDir, process.cwd(), 'the Host workspace must be distinct from the Client cwd')

  const createOutcome = await client.remote.workspace.create({ path: workspaceDir })
  assert.equal(createOutcome.ok, true, JSON.stringify(createOutcome))
  if (!createOutcome.ok) throw new Error('unreachable')
  const created = workspaceCreateResultOf(createOutcome.value)
  const environmentId = created.workspace.environmentId
  assert.ok(environmentId !== undefined && environmentId !== '', 'workspace create returns its environment id')
  const initialRow = await readWorkspaceRow(client, lifetime, created.workspace.workspaceId)
  assert.equal(initialRow.environmentId, environmentId)
  assert.deepEqual(initialRow.additionalPaths, [])

  const checkDeps = createCheckDeps(client, lifetime)
  const checked = await checkNativeWorkspaceEnvironmentResources([
    { kind: 'dir', path: extraA },
    { kind: 'dir', path: missingDir },
    { kind: 'dir', path: '.' },
  ], undefined, checkDeps)
  assert.deepEqual(checked, {
    kind: 'ok',
    value: {
      unavailable: [
        { kind: 'dir', path: missingDir },
        { kind: 'dir', path: '.' },
      ],
    },
  })
  assert.deepEqual(await checkNativeWorkspaceEnvironmentResources([], undefined, checkDeps), {
    kind: 'ok',
    value: { unavailable: [] },
  })

  const source: NativeWorkspaceEnvironmentUpdateSource = {
    get closed() { return lifetime.signal.aborted },
    lifetime: { signal: lifetime.signal },
    generation: client.connection.generation,
    isValidWorkspacePath: path => isAbsolute(path),
    updateEnvironment: request => client.remote.workspace.updateEnvironment(request as never),
  }
  const resources: { kind: 'dir'; path: string }[] = [
    { kind: 'dir', path: workspaceDir },
    { kind: 'dir', path: extraA },
    { kind: 'dir', path: extraB },
  ]
  const pendingUpdate = updateNativeWorkspaceEnvironment(environmentId, resources, source)
  resources[0]!.path = '/late-input'
  resources.push({ kind: 'dir', path: '/late-input-extra' })
  const updated = await pendingUpdate
  assert.deepEqual(updated, {
    kind: 'committed',
    value: {
      environmentId,
      resources: [
        { kind: 'dir', path: workspaceDir },
        { kind: 'dir', path: extraA },
        { kind: 'dir', path: extraB },
      ],
    },
  })
  const updatedRow = await readWorkspaceRow(client, lifetime, created.workspace.workspaceId)
  assert.deepEqual(updatedRow.additionalPaths, [extraA, extraB])

  const unknownEnvironment = await updateNativeWorkspaceEnvironment('environment-does-not-exist', [
    { kind: 'dir', path: workspaceDir },
  ], source)
  assert.equal(unknownEnvironment.kind, 'rejected')
  assert.equal(unknownEnvironment.kind === 'rejected' ? unknownEnvironment.code : undefined,
    'workspace/environment-not-found')

  const invalidSets: readonly (readonly NativeWorkspaceEnvironmentResource[])[] = [
    [
      { kind: 'dir', path: workspaceDir },
      { kind: 'dir', path: extraA },
      { kind: 'dir', path: extraA },
    ],
    [
      { kind: 'dir', path: workspaceDir },
      { kind: 'dir', path: missingDir },
    ],
  ]
  for (const invalid of invalidSets) {
    const refused = await updateNativeWorkspaceEnvironment(environmentId, invalid, source)
    assert.equal(refused.kind, 'rejected', JSON.stringify(refused))
    assert.equal(refused.kind === 'rejected' ? refused.code : undefined,
      'workspace/environment-resources-invalid')
  }
  const afterRefusals = await readWorkspaceRow(client, lifetime, created.workspace.workspaceId)
  assert.deepEqual(afterRefusals.additionalPaths, [extraA, extraB],
    'refused updates do not mutate the persisted environment baseline')
})
