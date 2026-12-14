/**
 * Direct credential adapter over the official credential store.
 *
 * The managed `$DSH_HOME/.credentials.yaml` store outranks the launch
 * environment, which outranks the invoking project's `.env`, which outranks the
 * harness-home `.env`; a saved value immediately wins over every environment
 * layer, and an unset value falls back to them. The TUI never re-implements
 * this order and never treats `source=env` as a stored secret record.
 *
 * FIXTURE (real): the official `dsh-credentials-local` service over an isolated
 * store, and the official `createLaunchEnvironmentSnapshot` with all three
 * layers. STAND-INS: the layer VALUES (controlled by the test) only.
 * ABSENT: the user's real `~/.dsh`, network, an Agent.
 *
 * @module @xmoon76/dsh-pi-tui/credentials-precedence-local.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { RemoteConfigPort } from '../../src/runtime/remote/config-remote.ts'
import type { CredentialConfig } from '../../src/runtime/config-port.ts'

const REF = credentialRef('DEEPSEEK_API_KEY')
const PROJECT_REF = credentialRef('PROJECT_ONLY_KEY')
const HOME_REF = credentialRef('HOME_ONLY_KEY')
const MISSING_REF = credentialRef('MISSING_KEY')

interface Fixture {
  readonly ctx: Context
  readonly credentials: {
    resolve(ref: unknown): Promise<{ value: string; source: string } | undefined>
    describe(ref: unknown): Promise<{ configured: boolean; source?: string; writable?: boolean }>
    set(ref: unknown, value: string): Promise<unknown>
    unset(ref: unknown): Promise<unknown>
  }
  readonly port: CredentialConfig
}

/** Mount the real credential store over a controlled three-layer snapshot. */
async function boot(life: TestLifecycle, workRoot: string, path?: string): Promise<Fixture> {
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  ctx.provide('launchEnvironment', createLaunchEnvironmentSnapshot([
    { source: 'process', values: { DEEPSEEK_API_KEY: 'from-process' } },
    { source: 'project-env', values: { DEEPSEEK_API_KEY: 'from-project-shadowed', PROJECT_ONLY_KEY: 'from-project' }, path: join(workRoot, 'project', '.env') },
    { source: 'user-env', values: { DEEPSEEK_API_KEY: 'from-home-shadowed', PROJECT_ONLY_KEY: 'from-home-shadowed', HOME_ONLY_KEY: 'from-home' }, path: join(workRoot, '.env') },
  ]) as never)
  await ctx.plugin(LocalCredentials, { path: path ?? join(workRoot, '.credentials.yaml'), watch: false })
  const credentials = ctx.get('credentials') as Fixture['credentials']
  const generation = { id: 1 }
  const port = new RemoteConfigPort({
    connection: { generation: { getSnapshot: () => generation, subscribe: () => () => {} } },
    remote: {
      $on: () => () => {},
      settings: { describe: async () => ({ ok: true, value: { writable: true, hasDocument: true, namespaces: [] } }), mutate: async () => ({ ok: true, value: {} }) },
      llm: { listConfigurableProviders: async () => ({ ok: true, value: [] }) },
      permissionPresets: { catalog: async () => ({ ok: true, value: { options: [] } }) },
      agentPresets: { list: async () => ({ ok: true, value: { presets: [] } }) },
      credentials: {
        describe: async (refs: readonly string[]) => ({
          ok: true,
          value: Object.fromEntries(await Promise.all(refs.map(async ref => [ref, await credentials.describe(ref)] as const))),
        }),
        set: async (ref: unknown, value: string) => ({ ok: true, value: await credentials.set(ref, value) }),
        unset: async (ref: unknown) => ({ ok: true, value: await credentials.unset(ref) }),
      },
    },
  } as never).credentials
  return { ctx, credentials, port }
}

test('the managed store outranks the launch environment, which outranks the .env layers', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const workRoot = life.tempDir('dsh-s2b-cred-')
  const fixture = await boot(life, workRoot)

  // Environment precedence exactly as the official contract states.
  assert.deepEqual(await fixture.credentials.resolve(REF), { value: 'from-process', source: 'env' })
  assert.equal((await fixture.credentials.resolve(PROJECT_REF))?.source, 'project-env')
  assert.equal((await fixture.credentials.resolve(HOME_REF))?.source, 'user-env')
  assert.equal(await fixture.credentials.resolve(MISSING_REF), undefined)
  // Presence/source are the same facts the TUI shows; the VALUE never rides.
  assert.deepEqual(await fixture.port.describeReference(REF), { configured: true, source: 'env' })

  // A stored value immediately wins over every environment layer...
  await fixture.port.setReference(REF, 'stored-value')
  assert.deepEqual(await fixture.credentials.resolve(REF), { value: 'stored-value', source: 'file' })
  assert.deepEqual(await fixture.port.describeReference(REF), { configured: true, source: 'file' })
  // ...and clearing it restores the environment fallback (never a stale value).
  await fixture.port.unsetReference(REF)
  assert.deepEqual(await fixture.credentials.resolve(REF), { value: 'from-process', source: 'env' })
  assert.deepEqual(await fixture.port.describeReference(REF), { configured: true, source: 'env' })

})

test('a value written through the Direct port is read by a fresh official store', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const workRoot = life.tempDir('dsh-s2b-cred-reload-')
  const path = join(workRoot, '.credentials.yaml')
  const first = await boot(life, workRoot, path)
  await first.port.setReference(REF, 'saved-by-this-process')
  await first.ctx.fiber.dispose()

  // A SECOND store instance reads the same file: the durable layer is the file,
  // not any in-process cache.
  const second = await boot(life, workRoot, path)
  assert.deepEqual(await second.credentials.resolve(REF), { value: 'saved-by-this-process', source: 'file' })
  assert.deepEqual(await second.port.describeReference(REF), { configured: true, source: 'file' })
})
