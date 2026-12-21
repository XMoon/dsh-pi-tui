/**
 * Zero-dependency companion-open seam shared by the Session Hub and the
 * companion pane host. Consumers inject a router; the default opens every
 * companion fullscreen in this process.
 *
 * @module @xmoon76/dsh-pi-tui/app/companion/open-router
 */

export type CompanionSlotClass = 'readonly-inspector' | 'interactive'

export type CompanionTargetPayload =
  | { readonly kind: 'terminal'; readonly sessionId: string; readonly terminalId: string }
  | {
      readonly kind: 'job'
      readonly sessionId: string
      readonly jobId: string
      readonly opening?: { readonly kind: string; readonly label: string; readonly status: string }
      /** Optional non-sensitive surface-tone hint for theme sync. */
      readonly theme?: 'dark' | 'light'
    }
  | {
      readonly kind: 'subagent'
      readonly parentSessionId: string
      readonly childSessionId: string
      readonly mode: 'one-shot' | 'continuable' | 'unknown'
      readonly depth?: number
      readonly label?: string
      readonly activity?: 'running' | 'inactive'
      readonly theme?: 'dark' | 'light'
    }
  | {
      readonly kind: 'side'
      readonly parentSessionId: string
      readonly sideSessionId: string
      readonly title?: string
      readonly theme?: 'dark' | 'light'
    }

export interface CompanionTargetSpec {
  /** Stable key used for in-flight deduplication and idempotent focus. */
  readonly targetKey: string
  readonly slotClass: CompanionSlotClass
  readonly title: string
  readonly cwd?: string
  /** Structured target for companion-client payloads. */
  readonly payload: CompanionTargetPayload
  /** Fallback used on narrow screens, handle-less hosts, forced fullscreen or split failure. */
  readonly openFullscreen: () => Promise<void>
}

export type CompanionOpenResult =
  | { readonly kind: 'opened-pane'; readonly host: string; readonly paneId: string }
  | { readonly kind: 'focused-existing'; readonly host: string; readonly paneId: string }
  | { readonly kind: 'opened-fullscreen'; readonly reason: 'forced' | 'mode-fullscreen' | 'narrow' | 'no-host' | 'split-failed' }
  | { readonly kind: 'deduped-in-flight' }

export interface CompanionOpenRouter {
  canSplitRight(): boolean
  open(
    spec: CompanionTargetSpec,
    options?: { readonly forceFullscreen?: boolean; readonly signal?: AbortSignal },
  ): Promise<CompanionOpenResult>
}

export function createFullscreenOnlyCompanionRouter(): CompanionOpenRouter {
  return {
    canSplitRight: () => false,
    open: async (spec, options) => {
      await spec.openFullscreen()
      return {
        kind: 'opened-fullscreen',
        reason: options?.forceFullscreen === true ? 'forced' : 'mode-fullscreen',
      }
    },
  }
}

export const fullscreenOnlyCompanionRouter: CompanionOpenRouter = createFullscreenOnlyCompanionRouter()

/**
 * Dynamically gate a companion router behind a live capability flag (for
 * example the experimental TSP renderer). When blocked, or before the concrete
 * controller exists, every open takes the fullscreen-only fallback and split
 * capability reads false.
 */
export function createGatedCompanionRouter(
  current: () => CompanionOpenRouter | undefined,
  blocked: () => boolean,
): CompanionOpenRouter {
  return {
    canSplitRight: () => !blocked() && current()?.canSplitRight() === true,
    open: (spec, options) => {
      if (blocked()) return fullscreenOnlyCompanionRouter.open(spec, options)
      return (current() ?? fullscreenOnlyCompanionRouter).open(spec, options)
    },
  }
}
