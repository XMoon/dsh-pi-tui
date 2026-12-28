/**
 * Shared test-only Remote Native qualification fixture.
 *
 * The installed module is loaded from the Scene's immutable profile install;
 * the hidden login always runs through the Supervisor-owned PTY and the real
 * loopback proxy. No helper writes the credential cache or invents a Host
 * identity.
 *
 * @module native-remote-fixture
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import {
  startNativeRemoteProxy,
  type NativeRemoteProxy,
  type NativeRemoteProxyOptions,
} from './native-remote-proxy.ts'
import type {
  SplitProcessHostHandle,
  SplitProcessScene,
} from './split-process-fixture.ts'
import type {
  NativeAttachOptions,
  NativeClient,
  NativeRemoteAttachOptions,
  NativeRemoteClient,
  NativeRemoteHostIdentity,
} from '../../src/app/remote-process/native-client.ts'

export interface InstalledNativeRemoteModule {
  readonly attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
  readonly attachRemoteNativeClient: (options: NativeRemoteAttachOptions) => Promise<NativeRemoteClient>
  readonly loginNativeRemote: (options: {
    readonly dshAnchor: string
    readonly profile: string
    readonly baseUrl: string
    readonly relogin?: boolean
  }) => Promise<{
    readonly kind: 'persisted' | 'already-authenticated'
    readonly identity: NativeRemoteHostIdentity
  }>
  readonly logoutNativeRemote: (options: {
    readonly dshAnchor: string
    readonly profile: string
    readonly baseUrl: string
  }) => Promise<'removed' | 'absent'>
}

export function preserveNativeEnvironment(): () => void {
  const saved = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR,
  }
  return () => {
    if (saved.HOME === undefined) delete process.env.HOME
    else process.env.HOME = saved.HOME
    if (saved.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved.DSH_HOME
    if (saved.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = saved.SPLIT_PROCESS_DSH_ANCHOR
  }
}

export function installIsolatedNativeEnv(scene: SplitProcessScene): void {
  process.env.HOME = scene.installation.base.env.HOME
  process.env.DSH_HOME = scene.installation.dshHome
  process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
}

export function installedNativeEntry(scene: SplitProcessScene): string {
  const entry = join(
    scene.installation.profileDir,
    'node_modules',
    '@xmoon76',
    'dsh-pi-tui',
    'dist',
    'native-client.mjs',
  )
  assert.ok(existsSync(entry), `installed Native entry is absent: ${entry}`)
  return entry
}

export async function loadInstalledNativeRemote(scene: SplitProcessScene): Promise<{
  readonly module: InstalledNativeRemoteModule
  readonly entry: string
}> {
  installIsolatedNativeEnv(scene)
  const entry = installedNativeEntry(scene)
  const module = await import(pathToFileURL(entry).href) as InstalledNativeRemoteModule
  return { module, entry }
}

export function hostOriginOf(host: SplitProcessHostHandle): string {
  return new URL(String(host.ready.localHost.origin)).origin
}

export async function startRemoteProxyForHost(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  options: Partial<NativeRemoteProxyOptions> = {},
): Promise<NativeRemoteProxy> {
  return await startNativeRemoteProxy({
    origin: hostOriginOf(host),
    ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
    ...(options.label === undefined ? {} : { label: options.label }),
    ...(options.preserveHost === undefined ? {} : { preserveHost: options.preserveHost }),
    ...(options.tls === undefined ? {} : { tls: options.tls }),
  })
}

export async function loginInstalledRemoteViaSupervisor(
  scene: SplitProcessScene,
  baseUrl: string,
  options: { readonly label?: string; readonly relogin?: true; readonly caCertPath?: string } = {},
): Promise<NativeRemoteHostIdentity> {
  const started = await scene.remoteQualificationStart({
    mode: 'native-login',
    baseUrl,
    ...(options.label === undefined ? {} : { label: options.label }),
    ...(options.relogin === undefined ? {} : { relogin: options.relogin }),
    ...(options.caCertPath === undefined ? {} : { caCertPath: options.caCertPath }),
  })
  assert.equal(started.action, 'login')
  assert.ok(started.result !== undefined, 'installed hidden login returned no result')
  assert.ok(
    started.result.kind === 'persisted' || started.result.kind === 'already-authenticated',
    `unexpected login kind ${String(started.result.kind)}`,
  )
  return started.result.identity
}

export function remoteAttachOptions(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  baseUrl: string,
  extra: Partial<NativeRemoteAttachOptions> = {},
): NativeRemoteAttachOptions {
  return {
    dshAnchor: scene.installation.anchor,
    profile: 'pi-tui',
    baseUrl,
    expectedScopeId: scene.scope.scopeId,
    expectedInstanceId: String(host.ready.localHost.instanceId),
    ...extra,
  }
}

export async function expectRejectionCode(decision: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown
  try {
    await decision
  } catch (error) {
    caught = error
  }
  assert.ok(caught !== undefined, `expected rejection code ${code}`)
  const actual = errorCode(caught)
  assert.equal(actual, code, `rejection was ${String(caught)}`)
}

export function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

export async function waitFor<T>(
  label: string,
  read: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 120_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (predicate(value)) return value
    if (Date.now() >= deadline) throw new Error(`${label}: timed out after ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

export type NativeAttachMode = 'local' | 'remote'

export interface InstalledAttacher {
  readonly mode: NativeAttachMode
  attach(host: SplitProcessHostHandle): Promise<NativeClient | NativeRemoteClient>
  login(host: SplitProcessHostHandle): Promise<void>
  relogin(host: SplitProcessHostHandle): Promise<void>
  close(): Promise<void>
  readonly remoteProxy: NativeRemoteProxy | undefined
  readonly remoteBaseUrl: string | undefined
}

/**
 * One Local or Remote installed attachment factory for the same business
 * body. Remote starts one real loopback proxy and an exact Supervisor-owned
 * hidden login; Local keeps the existing path unchanged.
 */
export async function createInstalledAttacher(
  scene: SplitProcessScene,
  mode: NativeAttachMode,
  options: {
    readonly prefix?: string
    readonly label?: string
    readonly tls?: { readonly keyPath: string; readonly certPath: string; readonly caPath: string }
  } = {},
): Promise<InstalledAttacher> {
  const { module } = await loadInstalledNativeRemote(scene)
  let proxy: NativeRemoteProxy | undefined
  let baseUrl: string | undefined
  let loginSequence = 0
  const context: InstalledAttacher = {
    mode,
    async login(host) {
      if (mode !== 'remote') return
      installIsolatedNativeEnv(scene)
      if (proxy === undefined) {
        proxy = await startRemoteProxyForHost(scene, host, {
          prefix: options.prefix ?? '/ui/',
          ...(options.tls === undefined ? {} : { tls: { keyPath: options.tls.keyPath, certPath: options.tls.certPath } }),
        })
        baseUrl = proxy.baseUrl
      }
      await loginInstalledRemoteViaSupervisor(scene, baseUrl!, {
        label: `${options.label ?? 'remote-attach'}-login-${String(++loginSequence)}`,
        ...(options.tls === undefined ? {} : { caCertPath: options.tls.caPath }),
      })
    },
    async relogin(host) {
      if (mode !== 'remote') throw new Error('relogin is only meaningful for Remote attach')
      installIsolatedNativeEnv(scene)
      if (proxy === undefined || baseUrl === undefined) {
        throw new Error('relogin requires an existing Remote proxy')
      }
      proxy.setUpstream(hostOriginOf(host), 'H2')
      await loginInstalledRemoteViaSupervisor(scene, baseUrl, {
        label: `${options.label ?? 'remote-attach'}-relogin-${String(++loginSequence)}`,
        relogin: true,
        ...(options.tls === undefined ? {} : { caCertPath: options.tls.caPath }),
      })
    },
    async attach(host) {
      installIsolatedNativeEnv(scene)
      if (mode === 'local') {
        return await module.attachNativeClient({
          dshAnchor: scene.installation.anchor,
          profile: 'pi-tui',
          expectedScopeId: scene.scope.scopeId,
          expectedInstanceId: String(host.ready.localHost.instanceId),
        })
      }
      if (baseUrl === undefined) throw new Error('Remote attach requires login before attach')
      return await module.attachRemoteNativeClient(remoteAttachOptions(scene, host, baseUrl))
    },
    async close() {
      const closing = proxy
      proxy = undefined
      if (closing !== undefined) await closing.close()
    },
    get remoteProxy() { return proxy },
    get remoteBaseUrl() { return baseUrl },
  }
  return context
}
