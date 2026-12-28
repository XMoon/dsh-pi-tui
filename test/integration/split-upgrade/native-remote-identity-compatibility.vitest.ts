/**
 * Dedicated same-runtime Remote identity transition qualification.
 *
 * The project runs the same test twice with genuine immutable same-version,
 * different-build artifacts selected explicitly by
 * `SPLIT_VITEST_REMOTE_IDENTITY_DIRECTION`:
 * - old-host: pre-R1 Host retained while the active Profile becomes the R1
 *   candidate; the new TUI falls back once to strict schema 1 and the installed
 *   Native entry refuses that valid old identity before graph/business.
 * - new-host: R1 candidate Host retained while the active Profile becomes the
 *   pre-R1 package; the same-build new TUI control runs first, then the old
 *   installed TUI/no-query and old Web CLI work against the retained Host.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { createUpgradeScene, type OpaqueHostHandle, type UpgradeScene } from '../../support/split-upgrade-fixture.ts'
import { startNativeRemoteProxy, type NativeRemoteProxy } from '../../support/native-remote-proxy.ts'

type Direction = 'old-host' | 'new-host'

function directionOfEnvironment(): Direction {
  const raw = process.env.SPLIT_VITEST_REMOTE_IDENTITY_DIRECTION
  if (raw !== 'old-host' && raw !== 'new-host') {
    throw new Error(
      `SPLIT_VITEST_REMOTE_IDENTITY_DIRECTION must be old-host or new-host; got ${JSON.stringify(raw)}`,
    )
  }
  return raw
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

async function spawnHeadlessNativeProbe(
  scene: UpgradeScene,
  baseUrl: string,
  scopeId: string,
  instanceId: string,
): Promise<{ readonly loginCode: string | null; readonly attachCode: string | null; readonly stderr: string }> {
  const packageRoot = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui')
  const entry = join(packageRoot, 'dist', 'native-client.mjs')
  expect(existsSync(entry), `the active profile Native entry is absent: ${entry}`).toBe(true)
  const script = [
    "const module = await import(process.env.REMOTE_ENTRY_URL)",
    "let loginCode = null",
    "let attachCode = null",
    "try {",
    "  await module.loginNativeRemote({ dshAnchor: process.env.REMOTE_ANCHOR, profile: 'pi-tui', baseUrl: process.env.REMOTE_BASE_URL })",
    "  loginCode = 'unexpected-success'",
    "} catch (error) { loginCode = typeof error?.code === 'string' ? error.code : 'unexpected-error:' + (error?.name ?? 'Error') }",
    "try {",
    "  const client = await module.attachRemoteNativeClient({ dshAnchor: process.env.REMOTE_ANCHOR, profile: 'pi-tui', baseUrl: process.env.REMOTE_BASE_URL, expectedScopeId: process.env.REMOTE_SCOPE, expectedInstanceId: process.env.REMOTE_INSTANCE })",
    "  await client.close()",
    "  attachCode = 'unexpected-success'",
    "} catch (error) { attachCode = typeof error?.code === 'string' ? error.code : 'unexpected-error:' + (error?.name ?? 'Error') }",
    "process.stdout.write(JSON.stringify({ loginCode, attachCode }) + '\\n')",
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    env: {
      ...process.env,
      HOME: scene.installation.base.env.HOME,
      DSH_HOME: scene.installation.dshHome,
      SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
      REMOTE_ENTRY_URL: pathToFileURL(entry).href,
      REMOTE_ANCHOR: scene.installation.anchor,
      REMOTE_BASE_URL: baseUrl,
      REMOTE_SCOPE: scopeId,
      REMOTE_INSTANCE: instanceId,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', chunk => { stdout += String(chunk) })
  child.stderr?.on('data', chunk => { stderr += String(chunk) })
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`headless Native probe timed out: ${stderr}`)) }, 120_000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }) })
  })
  expect({ code: exit.code, signal: exit.signal }, `headless probe exited abnormally: ${stderr}`).toEqual({ code: 0, signal: null })
  const parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as {
    readonly loginCode: string | null
    readonly attachCode: string | null
  }
  return { ...parsed, stderr }
}

test('actual Remote TUI and Native identity transition', { timeout: 900_000 }, async () => {
  const direction = directionOfEnvironment()
  const scene = await createUpgradeScene({ policy: 'compatibility' })
  let host: OpaqueHostHandle | undefined
  let proxy: NativeRemoteProxy | undefined
  let primary: unknown
  try {
    const oldSide = await scene.installOldSideBySide()
    expect(oldSide.buildId).toBe(scene.initialOldProfile.buildId)
    host = await scene.startHost({ source: 'side-old', scenario: 'long-turn' })
    expect(host.buildId).toBe(oldSide.buildId)
    const before = await scene.hostStatus(host)
    const identityBefore = {
      scopeId: before.localHost.scopeId,
      instanceId: before.localHost.instanceId,
      buildId: before.localHost.buildId,
      hostPid: before.localHost.hostPid,
    }
    const origin = String(before.localHost.origin)
    proxy = await startNativeRemoteProxy({ origin, prefix: '/ui/' })
    const baseUrl = proxy.baseUrl

    if (direction === 'old-host') {
      // The active Profile becomes the R1 candidate while the old Host stays.
      const switched = await scene.installNewProfileForReload()
      expect(switched.buildId).not.toBe(oldSide.buildId)
      const afterSwitch = await scene.hostStatus(host)
      expect(afterSwitch.localHost.instanceId).toBe(identityBefore.instanceId)
      expect(afterSwitch.localHost.buildId).toBe(identityBefore.buildId)

      // New schema2-first TUI accepts the valid strict schema1 old Host only
      // at initial authenticated selection, paints ready and exits cleanly.
      const started = await scene.remoteQualificationStart({
        mode: 'remote-tui',
        baseUrl,
        label: 'new-tui-old-host',
      })
      expect(started.action).toBe('ready')
      expect(started.record.promptObserved).toBe(true)
      expect(started.record.readyAt).toBeDefined()
      const newTuiIdentityRequests = proxy.observations.filter(observation =>
        observation.type === 'http_request' && observation.upstreamPath === '/api/pi-tui.remote-host')
      expect(newTuiIdentityRequests.length).toBeGreaterThan(0)
      for (const request of newTuiIdentityRequests) {
        expect(request.queryKeys).toEqual(['schema'])
        expect(request.cookiePresent).toBe(true)
      }
      const newTuiResponses = proxy.observations.filter(observation =>
        observation.type === 'http_response' && observation.path === '/ui/api/pi-tui.remote-host' && observation.status === 200)
      expect(newTuiResponses.length).toBeGreaterThan(0)
      expect(proxy.observations.some(observation =>
        observation.type === 'ws_upgrade' && observation.path === '/ui/api/remote.mux')).toBe(true)
      const closedTui = await scene.remoteQualificationClose(started.record.qualificationId)
      expect(closedTui.record.closed).toBe(true)
      expect(closedTui.record.verifiedTerminal).toEqual({ kind: 'native', code: 0, signal: null })

      // The same isolated TUI-populated cache is used by a separate installed
      // headless Native process: schema1 is unsupported for login and attach
      // before any graph/business, without prompting or rewriting the cache.
      const cachePath = join(scene.installation.dshHome, 'pi-tui-remote', 'credentials.json')
      expect(existsSync(cachePath), 'TUI login persisted no official cache').toBe(true)
      const cacheHashBefore = sha256File(cachePath)
      const postsBefore = proxy.observations.filter(observation =>
        observation.type === 'http_request' && observation.method === 'POST').length
      const probe = await spawnHeadlessNativeProbe(scene, baseUrl, identityBefore.scopeId, identityBefore.instanceId)
      expect(probe.loginCode, probe.stderr).toBe('REMOTE_NATIVE_UNSUPPORTED')
      expect(probe.attachCode, probe.stderr).toBe('REMOTE_NATIVE_UNSUPPORTED')
      expect(sha256File(cachePath), 'the unsupported Native negative changed the cache').toBe(cacheHashBefore)
      const postsAfter = proxy.observations.filter(observation =>
        observation.type === 'http_request' && observation.method === 'POST').length
      expect(postsAfter, 'the unsupported Native negative dispatched an exchange or business POST').toBe(postsBefore)
    } else {
      // Same-build new TUI control before the Profile switch.
      const newTui = await scene.remoteQualificationStart({
        mode: 'remote-tui',
        baseUrl,
        label: 'new-tui-new-host',
      })
      expect(newTui.action).toBe('ready')
      expect(newTui.record.readyAt).toBeDefined()
      const newControlIdentityRequests = proxy.observations.filter(observation =>
        observation.type === 'http_request' && observation.upstreamPath === '/api/pi-tui.remote-host')
      expect(newControlIdentityRequests.length).toBeGreaterThan(0)
      for (const request of newControlIdentityRequests) expect(request.queryKeys).toEqual(['schema'])
      const closedNew = await scene.remoteQualificationClose(newTui.record.qualificationId)
      expect(closedNew.record.verifiedTerminal).toEqual({ kind: 'native', code: 0, signal: null })

      // Active Profile switches to pre-R1 while the new Host stays retained.
      const switched = await scene.installNewProfileForReload()
      expect(switched.buildId).not.toBe(oldSide.buildId)
      const afterSwitch = await scene.hostStatus(host)
      expect(afterSwitch.localHost.scopeId).toBe(identityBefore.scopeId)
      expect(afterSwitch.localHost.instanceId).toBe(identityBefore.instanceId)
      expect(afterSwitch.localHost.buildId).toBe(identityBefore.buildId)
      expect(afterSwitch.localHost.hostPid).toBe(identityBefore.hostPid)

      // Old installed TUI uses its no-query identity selector and the existing
      // cache against the retained new Host, paints ready and exits cleanly.
      const observationsBeforeOld = proxy.observations.length
      const oldTui = await scene.remoteQualificationStart({
        mode: 'remote-tui',
        baseUrl,
        label: 'old-tui-new-host',
      })
      expect(oldTui.action).toBe('ready')
      expect(oldTui.record.promptObserved).toBe(false)
      expect(oldTui.record.readyAt).toBeDefined()
      const oldTuiIdentityRequests = proxy.observations.slice(observationsBeforeOld).filter(observation =>
        observation.type === 'http_request' && observation.upstreamPath === '/api/pi-tui.remote-host')
      expect(oldTuiIdentityRequests.length).toBeGreaterThan(0)
      for (const request of oldTuiIdentityRequests) {
        expect(request.queryKeys, 'the old TUI identity probe must stay no-query').toEqual([])
        expect(request.cookiePresent).toBe(true)
      }
      const oldTuiResponses = proxy.observations.slice(observationsBeforeOld).filter(observation =>
        observation.type === 'http_response' && observation.path === '/ui/api/pi-tui.remote-host' && observation.status === 200)
      expect(oldTuiResponses.length).toBeGreaterThan(0)
      expect(proxy.observations.slice(observationsBeforeOld).some(observation =>
        observation.type === 'ws_upgrade' && observation.path === '/ui/api/remote.mux')).toBe(true)
      const closedOld = await scene.remoteQualificationClose(oldTui.record.qualificationId)
      expect(closedOld.record.closed).toBe(true)
      expect(closedOld.record.verifiedTerminal).toEqual({ kind: 'native', code: 0, signal: null })

      // The real old installed Web CLI enable/url still works against the new
      // Host and preserves its exact identity.
      const enabled = await scene.webCli('enable')
      expect(enabled.exit).toEqual({ code: 0, signal: null })
      expect(enabled.stdout).toBe('web=enabled\n')
      expect(enabled.stderrEmpty).toBe(true)
      const url = await scene.webCli('url')
      expect(url.exit).toEqual({ code: 0, signal: null })
      expect(url.stdout).toBe('')
      expect(url.facts.urlShape).toBe('canonical')
      expect(url.facts.tokenPresent).toBe(true)
      expect(url.facts.exchangeStatus).toBe(303)
      expect(url.facts.cookieIssued).toBe(true)
      expect(url.facts.indexStatus).toBe(200)
      const finalStatus = await scene.hostStatus(host)
      expect(finalStatus.localHost.scopeId).toBe(identityBefore.scopeId)
      expect(finalStatus.localHost.instanceId).toBe(identityBefore.instanceId)
      expect(finalStatus.localHost.buildId).toBe(identityBefore.buildId)
      expect(finalStatus.localHost.hostPid).toBe(identityBefore.hostPid)
      expect(scene.pair.policy).toBe('compatibility')
    }
    await proxy.close()
    proxy = undefined
    const exit = await scene.stopHost(host)
    expect(exit.code).toBe(0)
    host = undefined
  } catch (error) {
    primary = error
    throw error
  } finally {
    try { await proxy?.close() } catch { /* primary cleanup owns failure */ }
    if (host !== undefined) {
      try { await scene.stopHost(host) } catch { /* already gone */ }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'Remote identity compatibility and Scene cleanup both failed')
      throw cleanupError
    }
  }
})
