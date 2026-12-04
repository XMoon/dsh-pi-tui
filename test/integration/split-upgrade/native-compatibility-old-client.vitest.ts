/**
 * Same-SemVer local/2 compatibility — the old package Client on the NEW Host.
 *
 * Kept in its OWN test file so the old installed Native entry is the only
 * Native Client module graph loaded in this realm; the reverse direction (new
 * Client on the old Host) lives in its own file/project.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { test } from 'vitest'

import { createUpgradeScene, requireSameInstalledProtocol, type OpaqueHostHandle, type UpgradeScene } from '../../support/split-upgrade-fixture.ts'
import type { NativeAttachOptions, NativeClient, NativeSession } from '../../../src/app/remote-process/native-client.ts'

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
  assert(status.localHost !== undefined, 'the old Host published no local identity')
  return await module.attachNativeClient({
    dshAnchor: scene.installation.anchor,
    profile: 'pi-tui',
    expectedScopeId: status.localHost.scopeId,
    expectedInstanceId: status.localHost.instanceId,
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

test('the old package Native Client owns an ordinary Session on the new Host across the same-SemVer pair', { timeout: 900_000 }, async () => {
  const scene = await createUpgradeScene({ policy: 'compatibility' })
  let host: OpaqueHostHandle | undefined
  let client: NativeClient | undefined
  try {
    setSceneEnvironment(scene)
    const oldSide = await scene.installOldSideBySide()
    const newSide = await scene.installNewSideBySide()
    assert.equal(oldSide.buildId, scene.initialOldProfile.buildId, 'the old side is the installed old build')
    assert.notEqual(oldSide.buildId, newSide.buildId, 'the pair carries two real builds')
    await requireSameInstalledProtocol(
      'the old package Native Client on the new Host',
      oldSide.packageRoot,
      newSide.packageRoot,
    )
    const oldHost = await scene.startHost({ source: 'profile', scenario: 'long-turn' })
    assert.equal(oldHost.buildId, oldSide.buildId, 'the old Host is the old side build')
    const oldExit = await scene.stopHost(oldHost)
    assert.equal(oldExit.code, 0, `the old Host did not stop before activation: ${JSON.stringify(oldExit)}`)
    await scene.activateNewProfileAfterOldStopped()
    host = await scene.startHost({ source: 'profile', scenario: 'long-turn' })
    assert.equal(host.buildId, newSide.buildId, 'the activated profile Host is the new side build')
    const module = await importNative(oldSide.packageRoot)
    client = await attach(scene, module, host)
    const cwd = join(scene.workRoot, 'native-old-client-workspace')
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    const workspace = committed<{ readonly workspace: { readonly workspaceId: string } }>(
      await client.createWorkspace(cwd),
      'old client: createWorkspace',
    )
    const created = committed<{ readonly sessionId: string }>(
      await client.createSession({ workspaceId: workspace.workspace.workspaceId, agentPreset: 'standard' }),
      'old client: createSession',
    )
    const session = ok<NativeSession>(await client.openSession(created.sessionId), 'old client: openSession')
    const snapshot = ok(await session.snapshot(), 'old client: snapshot')
    assert.equal(snapshot.sessionId, created.sessionId, 'the old Client read the exact returned Session')
    assert.equal(snapshot.openState, 'open', 'the old Client opened the real Session history')
    assert.ok(Array.isArray(ok(await session.history({ maxMessages: 10 }), 'old client: history').records),
      'the old Client received a real history page')
    await session.close()
    await client.close()
    client = undefined
    const exit = await scene.stopHost(host)
    host = undefined
    assert.equal(exit.code, 0, `the new Host did not stop cleanly: ${JSON.stringify(exit)}`)
  } finally {
    try { await client?.close() } catch { /* already closed */ }
    if (host !== undefined) {
      try { await scene.stopHost(host) } catch { /* already gone */ }
    }
    await scene.dispose()
  }
})
