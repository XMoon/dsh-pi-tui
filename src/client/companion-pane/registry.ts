/**
 * Companion pane-host registry: default host priority, the non-empty
 * multiplexer fence that prevents crossing into an outer terminal, and
 * cancellation-propagating probe selection.
 *
 * @module @xmoon76/dsh-pi-tui/client/companion-pane/registry
 */

import { cancellationError, isCancellation } from '../../runtime/process/tasks.ts'
import { createHerdrAppPaneHostAdapter } from './adapters/herdr-app.ts'
import { createRexPaneHostAdapter } from './adapters/rex.ts'
import { createTernPaneHostAdapter } from './adapters/tern.ts'
import { createTmuxPaneHostAdapter } from './adapters/tmux.ts'
import { createWeztermPaneHostAdapter } from './adapters/wezterm.ts'
import { createZellijPaneHostAdapter } from './adapters/zellij.ts'
import { throwIfPaneAborted } from './exec.ts'
import type {
  PaneAdapterDeps,
  PaneHostAdapter,
  PaneHostId,
  PaneHostProbeResult,
} from './types.ts'

export const MULTIPLEXER_MARKERS = ['TMUX', 'ZELLIJ', 'STY'] as const

export const DEFAULT_HOST_ORDER = ['tmux', 'zellij', 'herdr-app', 'tern', 'rex', 'wezterm'] as const

export type PaneHostSetting = 'auto' | PaneHostId

export interface ResolvedPaneHost {
  readonly adapter: PaneHostAdapter
  readonly probe: PaneHostProbeResult
}

/** Whether any non-empty multiplexer marker is present in the environment. */
export function hasActiveMultiplexer(env: NodeJS.ProcessEnv): boolean {
  return MULTIPLEXER_MARKERS.some(name => (env[name] ?? '') !== '')
}

/** Build all six built-in pane-host adapters in default priority order. */
export function createDefaultPaneHostAdapters(deps: PaneAdapterDeps): PaneHostAdapter[] {
  return [
    createTmuxPaneHostAdapter(deps),
    createZellijPaneHostAdapter(deps),
    createHerdrAppPaneHostAdapter(deps),
    createTernPaneHostAdapter(deps),
    createRexPaneHostAdapter(deps),
    createWeztermPaneHostAdapter(deps),
  ]
}

/**
 * Select candidate adapters for the current environment. A terminal-tier
 * adapter is never selected while a multiplexer marker is active, even when
 * the user explicitly names a terminal host; explicit selection only
 * disambiguates within the active tier.
 */
export function selectCandidateAdapters(
  adapters: readonly PaneHostAdapter[],
  env: NodeJS.ProcessEnv,
  hostSetting: PaneHostSetting,
): PaneHostAdapter[] {
  const byId = new Map(adapters.map(adapter => [adapter.id, adapter]))
  if (hostSetting !== 'auto') {
    const adapter = byId.get(hostSetting)
    if (adapter === undefined) return []
    if (adapter.tier === 'terminal' && hasActiveMultiplexer(env)) return []
    return adapter.matchesEnvironment() ? [adapter] : []
  }
  const tier = hasActiveMultiplexer(env) ? 'multiplexer' : 'terminal'
  const selected: PaneHostAdapter[] = []
  for (const id of DEFAULT_HOST_ORDER) {
    const adapter = byId.get(id)
    if (adapter !== undefined && adapter.tier === tier && adapter.matchesEnvironment()) {
      selected.push(adapter)
    }
  }
  return selected
}

/** Probe candidate hosts in order; cancellation always propagates. */
export async function probePaneHost(
  adapters: readonly PaneHostAdapter[],
  env: NodeJS.ProcessEnv,
  hostSetting: PaneHostSetting,
  signal?: AbortSignal,
): Promise<ResolvedPaneHost | undefined> {
  for (const adapter of selectCandidateAdapters(adapters, env, hostSetting)) {
    throwIfPaneAborted(signal)
    try {
      const probe = await adapter.probe(signal)
      throwIfPaneAborted(signal)
      if (probe !== undefined) return { adapter, probe }
    } catch (error) {
      if (signal?.aborted) {
        throw isCancellation(error) ? error : cancellationError('companion pane probe cancelled')
      }
      throw error
    }
  }
  return undefined
}
