/**
 * Built-in companion panel metadata and the stateless read-only panel catalog.
 * Slice 1 ships only the built-in descriptors; Slice 2 will supply a plugin
 * source without adding mutable state here.
 *
 * @module @xmoon76/dsh-pi-tui/app/companion/panel-registry
 */

import type { CompanionSlotClass } from './open-router.ts'
import type { CompanionProbeSnapshot } from './pane-controller.ts'
import type { CompanionHostSetting } from './settings.ts'

export type BuiltinCompanionPanelId = 'terminal' | 'job' | 'subagent' | 'side'

export interface CompanionPanelDescriptor {
  /** `terminal` | `job` | `subagent` | `side` | `ext:<owner>/<id>`. */
  readonly panelId: string
  readonly source: 'builtin' | 'plugin'
  /** Plugin stable owner used for grouping in /settings. */
  readonly owner?: string
  /** Display title (sanitize at the presentation boundary). */
  readonly label: string
  readonly description?: string
  readonly slotClass: CompanionSlotClass
  /** Deterministic sort: builtins first, then order ASC, then panelId ASC. */
  readonly order: number
}

export interface CompanionPanelPluginSource {
  list(): readonly CompanionPanelDescriptor[]
  get(panelId: string): CompanionPanelDescriptor | undefined
  subscribe(listener: () => void): () => void
}

export interface DynamicCompanionPanelPluginSource extends CompanionPanelPluginSource {
  attach(source: CompanionPanelPluginSource): () => void
  detach(source?: CompanionPanelPluginSource): void
}

/** Dynamic plugin-source bridge: plugins may register before or after the
 * surface mount, and live registry changes fan out to catalog subscribers. */
export function createDynamicCompanionPanelPluginSource(): DynamicCompanionPanelPluginSource {
  let current: CompanionPanelPluginSource | undefined
  let stopSourceSubscription: (() => void) | undefined
  let generation = 0
  const listeners = new Set<() => void>()

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // Isolate catalog/settings listeners so one subscriber cannot starve the fan-out.
      }
    }
  }

  const detach = (expected?: CompanionPanelPluginSource): void => {
    if (expected !== undefined && current !== expected) return
    if (current === undefined) return
    generation += 1
    const unsubscribe = stopSourceSubscription
    stopSourceSubscription = undefined
    current = undefined
    try {
      unsubscribe?.()
    } finally {
      notify()
    }
  }

  return {
    list: () => current?.list() ?? [],
    get: panelId => current?.get(panelId),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    attach: (source) => {
      const token = ++generation
      const previousUnsubscribe = stopSourceSubscription
      stopSourceSubscription = undefined
      if (previousUnsubscribe !== undefined) previousUnsubscribe()
      current = source
      try {
        stopSourceSubscription = source.subscribe(() => notify())
      } catch (error) {
        current = undefined
        throw error
      }
      notify()
      return () => {
        if (token === generation && current === source) detach()
      }
    },
    detach,
  }
}

export interface CompanionPanelCatalog {
  list(): readonly CompanionPanelDescriptor[]
  get(panelId: string): CompanionPanelDescriptor | undefined
  subscribe(listener: () => void): () => void
}

/**
 * Pure Layer 2 port exported here (zero `tui` imports; only `import type` from
 * `./pane-controller.ts` & `./settings.ts`) so bootstrap, the command surface,
 * commands, the settings command and the settings page share one structural
 * type without crossing layer boundaries.
 */
export interface CompanionPaneSettingsPort {
  readonly catalog: CompanionPanelCatalog
  readonly isAvailable: () => boolean
  readonly probeStatus: () => CompanionProbeSnapshot
  readonly warmProbe: (hostOverride?: CompanionHostSetting) => Promise<unknown>
  readonly subscribeProbeChange: (listener: () => void) => () => void
}

export const BUILTIN_COMPANION_PANELS: readonly CompanionPanelDescriptor[] = Object.freeze([
  Object.freeze({
    panelId: 'terminal',
    source: 'builtin' as const,
    label: 'Terminals',
    description: 'Interactive PTY terminal sessions from Session Hub',
    slotClass: 'interactive' as const,
    order: 10,
  }),
  Object.freeze({
    panelId: 'job',
    source: 'builtin' as const,
    label: 'Background Jobs',
    description: 'Read-only background job status & output inspectors',
    slotClass: 'readonly-inspector' as const,
    order: 20,
  }),
  Object.freeze({
    panelId: 'subagent',
    source: 'builtin' as const,
    label: 'Subagents',
    description: 'Subagent transcript inspectors & continuable sessions',
    slotClass: 'interactive' as const,
    order: 30,
  }),
  Object.freeze({
    panelId: 'side',
    source: 'builtin' as const,
    label: 'Side Conversations',
    description: 'Parallel side-chat threads alongside the main session',
    slotClass: 'interactive' as const,
    order: 40,
  }),
])

const BUILTIN_BY_ID: ReadonlyMap<string, CompanionPanelDescriptor> = new Map(
  BUILTIN_COMPANION_PANELS.map(panel => [panel.panelId, panel]),
)

function comparePanels(left: CompanionPanelDescriptor, right: CompanionPanelDescriptor): number {
  const leftRank = left.source === 'builtin' ? 0 : 1
  const rightRank = right.source === 'builtin' ? 0 : 1
  if (leftRank !== rightRank) return leftRank - rightRank
  if (left.order !== right.order) return left.order - right.order
  return left.panelId < right.panelId ? -1 : left.panelId > right.panelId ? 1 : 0
}

export function createCompanionPanelCatalog(
  pluginSource?: CompanionPanelPluginSource,
): CompanionPanelCatalog {
  return {
    list: () => [...BUILTIN_COMPANION_PANELS, ...(pluginSource?.list() ?? [])].sort(comparePanels),
    get: panelId => BUILTIN_BY_ID.get(panelId) ?? pluginSource?.get(panelId),
    subscribe: listener => pluginSource?.subscribe(listener) ?? (() => {}),
  }
}
