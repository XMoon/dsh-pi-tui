/**
 * Layer 1 companion-pane host adapter contract: the Client-local vocabulary
 * shared by the six host adapters, the registry, and the application-level
 * pane controller. Nothing here owns Host business state.
 *
 * @module @xmoon76/dsh-pi-tui/client/companion-pane/types
 */

export type PaneHostId = 'tmux' | 'zellij' | 'wezterm' | 'tern' | 'rex' | 'herdr-app'
export type PaneHostTier = 'multiplexer' | 'terminal'
export type PaneSplitDirection = 'right' | 'down'

export interface PaneHandle {
  readonly host: PaneHostId
  readonly paneId: string
  readonly auxId?: string
}

export interface PaneHostCapabilities {
  readonly supportsSizePercent: boolean
  readonly supportsSplitFromAnchor: boolean
  readonly supportsInPlaceReplace: boolean
  readonly supportsNoFocus: boolean
}

export interface PaneHostProbeResult {
  readonly host: PaneHostId
  readonly tier: PaneHostTier
  readonly anchorPaneId: string
  readonly capabilities: PaneHostCapabilities
  readonly auxId?: string
  readonly version?: string
}

export interface PaneSplitRequest {
  readonly anchorPaneId: string
  readonly auxId?: string
  readonly direction: PaneSplitDirection
  readonly replacePaneId?: string
  readonly sizePercent?: number
  readonly cwd?: string
  readonly title?: string
  readonly focus: boolean
  readonly argv: readonly string[]
}

export interface PaneHostAdapter {
  readonly id: PaneHostId
  readonly tier: PaneHostTier
  matchesEnvironment(): boolean
  probe(signal?: AbortSignal): Promise<PaneHostProbeResult | undefined>
  split(request: PaneSplitRequest, signal?: AbortSignal): Promise<PaneHandle>
  /** `true` = the host's current pane list contains the handle; `false` = a
   *  successful listing proves it absent. A command failure/timeout/invalid
   *  output rejects with PaneHostError (cancellation stays a cancellation) and
   *  is never a confirmed death. */
  isAlive(handle: PaneHandle, signal?: AbortSignal): Promise<boolean>
  focus(handle: PaneHandle, signal?: AbortSignal): Promise<void>
  close(handle: PaneHandle, signal?: AbortSignal): Promise<void>
}

export interface PaneExecResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly signal?: NodeJS.Signals | null
  readonly timedOut: boolean
  readonly notFound: boolean
  readonly errorCode?: string
}

export type PaneExecFile = (
  file: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv
    readonly timeoutMs: number
    readonly signal?: AbortSignal
  },
) => Promise<PaneExecResult>

export interface PaneAdapterDeps {
  readonly env: NodeJS.ProcessEnv
  readonly exec: PaneExecFile
  readonly platform?: NodeJS.Platform
  /** Whether a candidate path is a regular executable file; default `statSync(p).isFile()`. */
  readonly fileExists?: (path: string) => boolean
  /** PATH separator override for cross-platform tests; default `node:path#delimiter`. */
  readonly pathDelimiter?: string
  readonly timeoutMs?: number
}

export type PaneHostErrorCode =
  | 'invalid-request'
  | 'no-space'
  | 'floating-blocked'
  | 'pane-not-found'
  | 'timeout'
  | 'command-failed'
  | 'invalid-output'

export class PaneHostError extends Error {
  readonly code: PaneHostErrorCode
  readonly host: PaneHostId

  constructor(host: PaneHostId, code: PaneHostErrorCode, message: string) {
    super(message)
    this.name = 'PaneHostError'
    this.host = host
    this.code = code
  }
}
