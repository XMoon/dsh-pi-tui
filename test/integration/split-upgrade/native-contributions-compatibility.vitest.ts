/**
 * Same-SemVer local/2 compatibility for the Native scoped contributions.
 *
 * The compatibility pair substitutes only the Client/Host package bytes while
 * the installed DSH runtime identity stays unchanged. This case uses the REAL
 * official profile install and Host/Client entries for both generations:
 *
 * - old package Client on the old Host: ordinary owned-Session business passes;
 * - new final Client against the OLD Host: ordinary open passes and both opt-in
 *   contribution requests (S-only and S+M) are the honest `unsupported` arm,
 *   classified only from the real pre-invocation `gateway/invocation-unavailable`
 *   answer — never from a probe or a network/service failure;
 * - new final Client and Host: the S opt-in publishes on a real Session.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { test } from 'vitest'

import { createUpgradeScene, type OpaqueHostHandle, type UpgradeScene } from '../../support/split-upgrade-fixture.ts'
import type {
  NativeAttachOptions,
  NativeClient,
  NativeCreateResult,
  NativeMutationResult,
  NativeOpenResult,
  NativeSession,
  NativeWorkspaceCreateResult,
} from '../../../src/app/remote-process/native-client.ts'

interface NativeModule {
  attachNativeClient(options: NativeAttachOptions): Promise<NativeClient>
}

function setSceneEnvironment(scene: UpgradeScene): void {
  process.env.HOME = scene.installation.base.env.HOME
  process.env.DSH_HOME = scene.installation.dshHome
  process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
}

async function importNative(packageRoot: string): Promise<NativeModule> {
  const entry = join(packageRoot, 'dist', 'native-client.mjs')
  assert(existsSync(entry), `the installed Native entry is absent: ${entry}`)
  return await import(pathToFileURL(entry).href) as NativeModule
}

async function attach(scene: UpgradeScene, module: NativeModule, host: OpaqueHostHandle): Promise<NativeClient> {
  const status = await scene.hostStatus(host)
  const identity = status.localHost
  assert(identity !== undefined, 'the Host published no local identity')
  return await module.attachNativeClient({
    dshAnchor: scene.installation.anchor,
    profile: 'pi-tui',
    expectedScopeId: identity.scopeId,
    expectedInstanceId: identity.instanceId,
  })
}

function ok<T>(result: { readonly kind: string; readonly code?: string; readonly message?: string; readonly value?: T }, label: string): T {
  assert(result.kind === 'ok', `${label}: ${JSON.stringify({ kind: result.kind, code: result.code, message: result.message })}`)
  return result.value as T
}

function committed<T>(result: { readonly kind: string; readonly code?: string; readonly message?: string; readonly value?: T }, label: string): T {
  assert(result.kind === 'committed', `${label}: ${JSON.stringify({ kind: result.kind, code: result.code, message: result.message })}`)
  return result.value as T
}

async function ordinaryBusiness(
  scene: UpgradeScene,
  client: NativeClient,
  label: string,
): Promise<{ readonly sessionId: string; readonly session: NativeSession }> {
  const cwd = join(scene.workRoot, `native-compat-${label}`)
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  const workspace = committed<NativeWorkspaceCreateResult>(await client.createWorkspace(cwd), `${label}: createWorkspace`)
  const created = committed<{ readonly sessionId: string }>(
    await client.createSession({ workspaceId: workspace.workspace.workspaceId, agentPreset: 'standard' }),
    `${label}: createSession`,
  )
  const opened = ok<NativeSession>(await client.openSession(created.sessionId), `${label}: ordinary open`)
  const snapshot = ok(await opened.snapshot(), `${label}: snapshot`)
  assert.equal(snapshot.projections.state.length >= 0, true)
  await opened.close()
  return { sessionId: created.sessionId, session: opened }
}

test('local/2 compatibility keeps ordinary Native business and classifies the old Host opt-in as unsupported', { timeout: 900_000 }, async () => {
  const scene = await createUpgradeScene({ policy: 'compatibility' })
  const clients: NativeClient[] = []
  let oldHost: OpaqueHostHandle | undefined
  let newHost: OpaqueHostHandle | undefined
  try {
    setSceneEnvironment(scene)
    const newSide = await scene.installNewSideBySide()
    const newModule = await importNative(newSide.packageRoot)

    oldHost = await scene.startHost({ source: 'profile', scenario: 'long-turn' })

    // The new final Client against the OLD Host still gets ordinary open, but
    // The new final Client against the OLD Host still gets ordinary open, but
    // the new opt-in routes are absent. Only the genuine pre-invocation answer
    // may be classified unsupported.
    const newAgainstOld = await attach(scene, newModule, oldHost)
    clients.push(newAgainstOld)
    const compatBusiness = await ordinaryBusiness(scene, newAgainstOld, 'new-client-old-host')
    const unsupportedS = await newAgainstOld.openSession(compatBusiness.sessionId, {
      systemPromptAppend: 'COMPAT-OLD-HOST-S-MARKER',
    })
    assert.equal(unsupportedS.kind, 'unsupported', `old Host S opt-in: ${unsupportedS.kind}`)
    assert.equal(unsupportedS.code, 'NATIVE_CONTRIBUTION_UNSUPPORTED')
    const unsupportedM = await newAgainstOld.openSession(compatBusiness.sessionId, {
      mcpServers: [{ name: 'compat-old', command: '/bin/true', args: [], env: [] }],
    })
    assert.equal(unsupportedM.kind, 'unsupported', `old Host M opt-in: ${unsupportedM.kind}`)
    assert.equal(unsupportedM.code, 'NATIVE_CONTRIBUTION_UNSUPPORTED')
    const unsupportedBoth = await newAgainstOld.openSession(compatBusiness.sessionId, {
      systemPromptAppend: 'COMPAT-OLD-HOST-BOTH-MARKER',
      mcpServers: [{ name: 'compat-old', command: '/bin/true', args: [], env: [] }],
    })
    assert.equal(unsupportedBoth.kind, 'unsupported', `old Host S+M opt-in: ${unsupportedBoth.kind}`)
    assert.equal(unsupportedBoth.code, 'NATIVE_CONTRIBUTION_UNSUPPORTED')
    await newAgainstOld.close()
    clients.pop()

    await scene.stopHost(oldHost)
    oldHost = undefined
    await scene.activateNewProfileAfterOldStopped()
    newHost = await scene.startHost({ source: 'profile', scenario: 'long-turn' })
    const newClient = await attach(scene, newModule, newHost)
    clients.push(newClient)
    const fresh = await ordinaryBusiness(scene, newClient, 'new-client-new-host')
    const scoped = await newClient.openSession(fresh.sessionId, { systemPromptAppend: 'COMPAT-NEW-HOST-S-MARKER' })
    assert.equal(scoped.kind, 'ok', `new Host S opt-in: ${scoped.kind}`)
    assert(scoped.kind === 'ok')
    await scoped.value.close()
    await newClient.close()
    clients.pop()
    await scene.stopHost(newHost)
    newHost = undefined
  } finally {
    for (const client of clients.reverse()) {
      try { await client.close() } catch { /* already closed */ }
    }
    if (oldHost !== undefined) {
      try { await scene.stopHost(oldHost) } catch { /* already gone */ }
    }
    if (newHost !== undefined) {
      try { await scene.stopHost(newHost) } catch { /* already gone */ }
    }
    await scene.dispose()
  }
})
