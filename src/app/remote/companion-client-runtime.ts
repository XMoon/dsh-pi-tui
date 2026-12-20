/**
 * The lightweight companion Client target loader (Tier-Light / Tier-Inspector).
 *
 * This module deliberately never imports `client-runtime.ts` or any of the 21
 * generated `/remote` contributions. It reuses only the shared loader
 * primitives and the `(realpath(anchor), bundleId)` single-flight bundle
 * capture from `client-module-loader.ts`, then loads exactly the one target
 * domain the companion process needs.
 *
 * @module app/remote/companion-client-runtime
 */

import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import {
  captureScopedClientBundleOnce,
  requireRemoteContribution,
} from './client-module-loader.ts'

const TERMINAL_REMOTE_SPECIFIER = '@deepseek-ai/dsh-api-terminal-controller/remote'
const GATEWAY_CLIENT_SPECIFIER = '@deepseek-ai/dsh-api-gateway/client'
const JOB_REMOTE_SPECIFIER = '@deepseek-ai/dsh-api-job-controller/remote'
const GATEWAY_BUNDLE_ID = '@deepseek-ai/dsh-api-gateway'
const JOB_BUNDLE_ID = '@deepseek-ai/dsh-api-job-controller'

export interface CompanionJobClientModule {
  readonly apply: (ctx: Context) => void
  readonly inject: readonly string[]
}

export interface InstalledCompanionJobModules {
  readonly remote: TypertRemoteContribution
  readonly client: CompanionJobClientModule
}

const terminalRemoteByAnchor = new Map<string, Promise<TypertRemoteContribution>>()
const jobModulesByAnchor = new Map<string, Promise<InstalledCompanionJobModules>>()

/**
 * Load only the generated `terminal` Remote contribution from the installed
 * DSH anchor, with no `window.__ModuleLoader__` shim and no Client bundle.
 */
export function loadInstalledCompanionTerminalRemote(dshAnchor: string): Promise<TypertRemoteContribution> {
  const anchor = realpathSync(dshAnchor)
  let pending = terminalRemoteByAnchor.get(anchor)
  if (pending === undefined) {
    pending = (async (): Promise<TypertRemoteContribution> => {
      const requireFromAnchor = createRequire(anchor)
      const resolved = requireFromAnchor.resolve(TERMINAL_REMOTE_SPECIFIER)
      const namespace = await import(pathToFileURL(resolved).href) as { readonly default?: unknown }
      return requireRemoteContribution(TERMINAL_REMOTE_SPECIFIER, namespace.default)
    })()
    terminalRemoteByAnchor.set(anchor, pending)
  }
  return pending
}

/**
 * Load the official Jobs Client bundle through the scoped loader and the
 * generated `job` Remote contribution. The Node-variant Gateway Client bundle
 * is admitted first so the browser-form Jobs factory resolves the SAME installed
 * Gateway module instance as the local transport.
 */
export function loadInstalledCompanionJobModules(dshAnchor: string): Promise<InstalledCompanionJobModules> {
  const anchor = realpathSync(dshAnchor)
  let pending = jobModulesByAnchor.get(anchor)
  if (pending === undefined) {
    pending = captureInstalledCompanionJobModules(anchor)
    jobModulesByAnchor.set(anchor, pending)
  }
  return pending
}

async function captureInstalledCompanionJobModules(anchor: string): Promise<InstalledCompanionJobModules> {
  const requireFromAnchor = createRequire(anchor)
  const gateway = await captureScopedClientBundleOnce({
    anchor,
    bundleId: GATEWAY_BUNDLE_ID,
    specifier: GATEWAY_CLIENT_SPECIFIER,
    expectedIds: [GATEWAY_BUNDLE_ID],
    accepted: [],
    requireFromAnchor,
  })
  const client = await captureScopedClientBundleOnce({
    anchor,
    bundleId: JOB_BUNDLE_ID,
    specifier: `${JOB_BUNDLE_ID}/client`,
    expectedIds: [GATEWAY_BUNDLE_ID, JOB_BUNDLE_ID],
    accepted: [{ id: GATEWAY_BUNDLE_ID, module: gateway }],
    requireFromAnchor,
  })
  const resolved = requireFromAnchor.resolve(JOB_REMOTE_SPECIFIER)
  const namespace = await import(pathToFileURL(resolved).href) as { readonly default?: unknown }
  return {
    remote: requireRemoteContribution(JOB_REMOTE_SPECIFIER, namespace.default),
    client: client as CompanionJobClientModule,
  }
}
