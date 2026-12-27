/**
 * Host credential-record trust boundaries through the real Gateway and store:
 * invalid keys, non-Owner invocations and an unavailable official store.
 * Complete metadata, empty-store and exact-delete success are exercised by
 * pi-tui-credential-records-wire.vitest.ts through the generated Client Remote.
 */

import { hostConnection } from '../support/host-connection.ts'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteApplicationHostFixture } from '../support/remote-application-fixture.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { PI_TUI_CREDENTIAL_RECORDS_NAMESPACE } from '../../src/runtime/remote/pi-tui-credential-records-contract.ts'
import { PiTuiCredentialRecordsHostService } from '../../src/app/host/features/credential-records.ts'

type Host = Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>

/** Nonempty records for the no-mutation refusal controls. */
const GRANT_TOKEN = 'f7b-grant-token-sentinel'
const API_KEY_VALUE = 'f7b-api-key-value-sentinel'
const API_ENV_VALUE = 'f7b-env-value-sentinel'
const FOREIGN_TOKEN = 'f7b-foreign-token-sentinel'
const ACCOUNT_TOKEN = 'f7b-account-token-sentinel'

const GRANT_KEY = credentialKey('llm-pi-ai', 'f7b-grant')
const API_KEY_KEY = credentialKey('llm-pi-ai', 'f7b-api-key')
const FOREIGN_KEY = credentialKey('other-plugin', 'f7b-orphan')
const ACCOUNT_KEY = credentialKey('deepseek-account-platform', 'default')

interface HostFixture {
  readonly ctx: Host['ctx']
  readonly peerA: PeerScope
  readonly nonOwner: PeerScope
  readonly invoke: (method: string, args: Record<string, unknown>, peer: PeerScope) => Promise<unknown>
  dispose(): Promise<void>
}

async function hostFixture(life: TestLifecycle, presetId: string): Promise<HostFixture> {
  const host = await createRemoteApplicationHostFixture(life, presetId)
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  const connection = hostConnection(host.ctx)
  const peerA = connection.browserPeer
  // The pinned protocol declares only the Owner principal; a synthetic peer is
  // the only way to prove the ACL refuses a NON-owner before the store is read.
  // This is the negative control, never a stand-in for a production identity.
  const nonOwner = connection.createPeer({ principal: { kind: 'viewer' } } as never)
  const gateway = host.ctx.typertGateway
  return {
    ctx: host.ctx,
    peerA,
    nonOwner,
    invoke: (method, args, peer) => gateway.invoke({
      namespace: PI_TUI_CREDENTIAL_RECORDS_NAMESPACE,
      method,
      args,
      peer,
      signal: new AbortController().signal,
    }),
    dispose: async () => {
      await nonOwner.dispose()
      await hostRuntime.dispose()
      await host.dispose()
    },
  }
}

/** Seed every record through the OFFICIAL read-modify-write path. */
async function seedRecords(ctx: Host['ctx']): Promise<void> {
  const credentials = ctx.credentials
  await credentials.modifyRecord(GRANT_KEY, async () => ({
    kind: 'grant',
    payload: { token: GRANT_TOKEN },
  }))
  await credentials.modifyRecord(API_KEY_KEY, async () => ({
    kind: 'api-key',
    key: API_KEY_VALUE,
    env: { F7B_ENV: API_ENV_VALUE },
  }))
  await credentials.modifyRecord(FOREIGN_KEY, async () => ({
    kind: 'grant',
    payload: { token: FOREIGN_TOKEN },
  }))
  await credentials.modifyRecord(ACCOUNT_KEY, async () => ({
    kind: 'grant',
    payload: { token: ACCOUNT_TOKEN },
  }))
}

test('malformed keys are refused before the official store and nothing is written', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await hostFixture(life, 'f7b-host-invalid')
  try {
    await seedRecords(host.ctx)
    for (const invalid of ['not a key', 'DEEPSEEK_API_KEY', 'llm-pi-ai/extra/slash', 'LLM-PI-AI/Upper', '']) {
      // The Gateway's strict key codec refuses the wire field BEFORE the Host
      // method runs — a definite refusal, never a dispatched store mutation.
      await assert.rejects(host.invoke('delete', { key: invalid }, host.peerA),
        /boundary validation|valid <scope>\/<id> credential key/u,
        `the Host must refuse ${JSON.stringify(invalid)}`)
    }
    // The service-level official grammar check is the second layer: reached only
    // if the wire codec were bypassed (a direct Host call).
    const peer = { principal: { kind: 'owner' } as const, signal: new AbortController().signal }
    const direct = host.ctx.extend({ invocation: { peer, signal: new AbortController().signal } })
      .get('piTuiCredentialRecords') as { delete(key: string, signal: AbortSignal): Promise<unknown> }
    await assert.rejects(direct.delete('not a key', new AbortController().signal),
      /valid <scope>\/<id> credential key/u)
    assert.deepEqual([...(await host.ctx.credentials.listRecords()).map(record => record.key)].sort(),
      [ACCOUNT_KEY, API_KEY_KEY, FOREIGN_KEY, GRANT_KEY].sort(),
      'a refused argument must never touch the store')
  } finally {
    await host.dispose()
  }
})

test('a non-Owner peer cannot read or delete credential records', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await hostFixture(life, 'f7b-host-acl')
  try {
    await seedRecords(host.ctx)
    // The official RemoteAccess gate refuses the non-owner peer before the
    // bridge method itself runs (the production outer ACL).
    await assert.rejects(host.invoke('list', {}, host.nonOwner),
      /access denied|restricted to the authenticated Owner peer/u,
      'a non-owner peer must not read the record metadata')
    await assert.rejects(host.invoke('delete', { key: GRANT_KEY }, host.nonOwner),
      /access denied|restricted to the authenticated Owner peer/u,
      'a non-owner peer must not delete a record')
    // The bridge's OWN Owner check is the second layer (reached when the outer
    // decider is broader than the endpoint contract).
    const invocation = {
      peer: { principal: { kind: 'viewer' } as const, signal: new AbortController().signal },
      signal: new AbortController().signal,
    }
    const traced = host.ctx.extend({ invocation }).get('piTuiCredentialRecords') as {
      list(signal: AbortSignal): Promise<unknown>
      delete(key: string, signal: AbortSignal): Promise<unknown>
    }
    await assert.rejects(traced.list(new AbortController().signal), /restricted to the authenticated Owner peer/u)
    await assert.rejects(traced.delete(GRANT_KEY, new AbortController().signal), /restricted to the authenticated Owner peer/u)
    assert.deepEqual([...(await host.ctx.credentials.listRecords()).map(record => record.key)].sort(),
      [ACCOUNT_KEY, API_KEY_KEY, FOREIGN_KEY, GRANT_KEY].sort())
    assert.notEqual(await host.ctx.credentials.readRecord(GRANT_KEY), undefined)
  } finally {
    await host.dispose()
  }
})

test('a Host without the credentials store refuses reads and deletes', async ({ onTestFinished }) => {
  // The bridge is constructed directly because the runtime's other rows are
  // irrelevant here; `inject` is only ['typert'], so a missing credentials
  // service cannot keep the runtime fiber from completing (asserted in
  // `test/app/pi-tui-host-runtime.vitest.ts`).
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  new PiTuiCredentialRecordsHostService(ctx, { credentials: () => undefined })
  const peer = { principal: { kind: 'owner' } as const, signal: new AbortController().signal }
  const invocation = { peer, signal: new AbortController().signal }
  const service = ctx.extend({ invocation }).get('piTuiCredentialRecords') as {
    list(signal: AbortSignal): Promise<unknown>
    delete(key: string, signal: AbortSignal): Promise<unknown>
  }
  await assert.rejects(service.list(new AbortController().signal), /credentials service is not installed/u,
    'a missing Host store must be a definite failure, never an empty successful list')
  await assert.rejects(service.delete('llm-pi-ai/f7b-grant', new AbortController().signal),
    /credentials service is not installed/u)
})
