/**
 * Transport-neutral semantic port for the optional Host Worktree UI
 * capability.
 *
 * The Host `worktreeUi` Remote, the Session worktree projection and the Host
 * `worktrees` service are the sole authorities for request, creation,
 * restoration, recovery and archive cleanup state. This port mirrors the
 * official DTOs without importing Host or generated-client modules so the
 * application and TUI layers stay renderer- and transport-neutral.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/worktree-port
 */

/** One creation or restoration stage. */
export type WorktreePhase = 'fetch' | 'prepare' | 'checkout'

/** One restoration stage (a restoration never fetches). */
export type WorktreeRestorationPhase = Exclude<WorktreePhase, 'fetch'>

/** Why the Session's sandbox blocks creating a worktree. */
export type SessionWorktreeBlocker = 'outside-writable-root' | 'read-only'

/** Why the Session's checkout cannot host a new worktree. */
export type WorktreeUiBlocker = 'not-git' | SessionWorktreeBlocker

/** Inspection result for the checkout a Session works in. */
export type WorktreeUiCheckout =
  | { readonly state: 'pending' }
  | { readonly state: 'none' }
  | { readonly state: 'failed'; readonly message: string }
  | {
    readonly state: 'ready'
    readonly checkout: { readonly branch: string | null; readonly commit: string | null }
  }

/** One open worktree request. */
export interface SessionWorktreeRequest {
  readonly from: string | null
  readonly name: string | null
}

/** The worktree a Session requested before its first step and entered. */
export interface SessionWorktree {
  readonly path: string
  readonly branch: string
  readonly from: string | null
  readonly baseCommit: string
  readonly repositoryRoot: string
}

/** One running creation of a requested worktree. */
export interface SessionWorktreeCreation {
  readonly phase: WorktreePhase
  readonly branch: string
  readonly from: string | null
  readonly fetch: boolean
  readonly held: boolean
}

/** One running restoration of a removed worktree. */
export interface SessionWorktreeRestoration {
  readonly phase: WorktreeRestorationPhase
}

/** The last failed attempt to create the requested worktree for a message. */
export interface SessionWorktreeFailure {
  readonly branch: string | null
  readonly from: string | null
  readonly fetch: boolean
  readonly phase: WorktreePhase
  readonly message: string
  readonly exists: boolean
}

/** The recorded worktree whose directory is missing or incompletely restored. */
export interface MissingSessionWorktree {
  readonly branchExists: boolean | null
}

/** What a waiting message of the Session waits for before its turn starts. */
export type SessionWorktreeWaiting = 'creation' | 'restoration'

/** The request, creation and restoration of the worktree one Session starts in. */
export interface SessionWorktreeState {
  readonly editable: boolean
  readonly namePrefix: string
  readonly request: SessionWorktreeRequest | null
  readonly created: SessionWorktree | null
  readonly creation: SessionWorktreeCreation | null
  readonly failure: SessionWorktreeFailure | null
  readonly missing: MissingSessionWorktree | null
  readonly restoration: SessionWorktreeRestoration | null
  readonly waiting: SessionWorktreeWaiting | null
}

/** Worktree facts of one Session plus why the checkout cannot host a worktree. */
export interface WorktreeUiWorktree extends SessionWorktreeState {
  readonly blocker: WorktreeUiBlocker | null
}

/** Everything the Worktree surfaces show for one Session. */
export interface WorktreeUiState {
  readonly directory: string
  readonly checkout: WorktreeUiCheckout
  readonly worktree: WorktreeUiWorktree
}

/** A branch a new worktree can start from. */
export interface WorktreeBaseBranch {
  readonly ref: string
  readonly name: string
}

/** A remote's default branch. */
export interface WorktreeRemoteDefault extends WorktreeBaseBranch {
  readonly remote: string
}

/** Remote-tracking branches of one remote, excluding its default branch. */
export interface WorktreeRemoteBranches {
  readonly name: string
  readonly repository: string | null
  readonly branches: readonly WorktreeBaseBranch[]
}

/** Branches offered as the base of a new worktree whose names contain a query. */
export interface WorktreeBases {
  readonly current: WorktreeBaseBranch | null
  readonly defaults: readonly WorktreeRemoteDefault[]
  readonly local: readonly WorktreeBaseBranch[]
  readonly remotes: readonly WorktreeRemoteBranches[]
}

/** Process-local state of one archive-triggered cleanup of a checkout. */
export interface WorktreeCleanup {
  readonly revision: number
  readonly status: 'scheduled' | 'retained' | 'removed' | 'failed'
}

/** Outcome of one semantic Worktree mutation. */
export type WorktreeActionOutcome =
  | { readonly kind: 'committed' }
  | { readonly kind: 'rejected'; readonly code: string; readonly message: string }
  | { readonly kind: 'unavailable'; readonly message: string }
  | { readonly kind: 'denied'; readonly message: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'indeterminate'; readonly code?: string; readonly message: string }

/** Outcome of one semantic Worktree read. */
export type WorktreeReadOutcome<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'unavailable'; readonly message: string }
  | { readonly kind: 'denied'; readonly message: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed'; readonly code?: string; readonly message: string }

/** One open follow stream of Host worktree states. */
export interface WorktreeFollowHandle extends AsyncIterable<WorktreeUiState> {
  dispose(): void
}

/** The semantic Worktree port over the official Host Worktree capability. */
export interface WorktreePort {
  /** True when the Client mounted the generated `worktreeUi` Remote namespace. */
  available(): boolean
  /** Follow one Session's live worktree state until the signal aborts or the port disposes. */
  follow(sessionId: string, signal?: AbortSignal): WorktreeFollowHandle
  /** Ask the Host to inspect the followed checkout again. */
  revisit(sessionId: string, signal?: AbortSignal): Promise<WorktreeReadOutcome<WorktreeUiState | null>>
  /** List branches usable as the base of a new worktree. */
  worktreeBases(sessionId: string, query: string, signal?: AbortSignal): Promise<WorktreeReadOutcome<WorktreeBases>>
  /** Record or replace the Session's open worktree request. */
  requestWorktree(
    sessionId: string,
    from: string | null,
    name: string | null,
    signal?: AbortSignal,
  ): Promise<WorktreeActionOutcome>
  /** Withdraw the open worktree request. */
  cancelWorktree(sessionId: string, signal?: AbortSignal): Promise<WorktreeActionOutcome>
  /** Stop a held creation while keeping the request open. */
  stopCreation(sessionId: string, signal?: AbortSignal): Promise<WorktreeActionOutcome>
  /** Retry the worktree a message waits for, optionally fetching a remote base again. */
  retryWorktree(sessionId: string, fetch: boolean, signal?: AbortSignal): Promise<WorktreeActionOutcome>
  /** Check out a missing created worktree again at its recorded directory. */
  restoreWorktree(sessionId: string, signal?: AbortSignal): Promise<WorktreeActionOutcome>
  /** Move the Session back to its source checkout. */
  continueInProject(sessionId: string, signal?: AbortSignal): Promise<WorktreeActionOutcome>
  /** Read or await the archive cleanup of a Session's checkout. */
  worktreeCleanup(sessionId: string, revision: number | null): Promise<WorktreeReadOutcome<WorktreeCleanup | null>>
  /** Release adapter-owned subscriptions and active follow streams. */
  dispose(): void
}
