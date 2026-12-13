/**
 * Shared test stand-in for the official Host `workspaceRegistry`
 * (`@deepseek-ai/dsh-workspace`), the ONE Workspace authority the Direct
 * `SessionLifecycle` resolves before an ordinary create.
 *
 * The fake reproduces exactly the three faces the adapter consumes — `create`
 * (create-or-reuse by canonical path), `get` and `list` — plus the entity's
 * header-validated `sessionIds`/`attachSession`. It does NOT run real the
 * filesystem: a harness that needs path canonicalization must pass its own
 * `canonical` mapping.
 *
 * @module @xmoon76/dsh-pi-tui/support/workspace-registry
 */

/** One fake Host Workspace row (the official `Workspace` structural subset). */
export interface FakeHostWorkspace {
  readonly id: string
  readonly path: string
  readonly sessionIds: string[]
  attachSession(sessionId: unknown): Promise<void>
}

/** The official Host registry subset the Direct lifecycle and the archive
 *  facts/mutation adapters consume. The registry-global Session sets are
 *  complete arrays, never increments. */
export interface FakeHostWorkspaceRegistry {
  create(path: string): Promise<FakeHostWorkspace>
  get(id: string): FakeHostWorkspace | undefined
  list(): readonly FakeHostWorkspace[]
  readonly archivedSessionIds: readonly string[]
  readonly pinnedSessionIds: readonly string[]
  archiveSession(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  pinSession(sessionId: string): Promise<void>
  unpinSession(sessionId: string): Promise<void>
}

/**
 * Build one fake registry. `canonical` maps a proposed path to the canonical
 * path the registry stores (identity by default, like a harness that runs no
 * realpath); a repeated canonical path reuses the SAME Workspace identity.
 */
export function createFakeHostWorkspaceRegistry(options: {
  readonly canonical?: (path: string) => string
} = {}): {
  registry: FakeHostWorkspaceRegistry
  workspaces: FakeHostWorkspace[]
  /** The fake's live archive/pin sets (the registry owns them). */
  archived: string[]
  pinned: string[]
} {
  const workspaces: FakeHostWorkspace[] = []
  const archived: string[] = []
  const pinned: string[] = []
  const make = (id: string, path: string): FakeHostWorkspace => ({
    id,
    path,
    sessionIds: [],
    attachSession: async (sessionId) => {
      const text = String(sessionId)
      const row = workspaces.find(candidate => candidate.id === id)
      if (row !== undefined && !row.sessionIds.includes(text)) row.sessionIds.unshift(text)
    },
  })
  const registry: FakeHostWorkspaceRegistry = {
    create: async (path) => {
      const canonical = options.canonical?.(path) ?? path
      const existing = workspaces.find(workspace => workspace.path === canonical)
      if (existing !== undefined) return existing
      const created = make(`workspace-${String(workspaces.length + 1)}`, canonical)
      workspaces.push(created)
      return created
    },
    get: (id) => workspaces.find(workspace => workspace.id === id),
    list: () => workspaces,
    get archivedSessionIds() { return [...archived] },
    get pinnedSessionIds() { return [...pinned] },
    async archiveSession(sessionId, options) {
      void options
      const text = String(sessionId)
      if (archived.includes(text)) return
      archived.push(text)
      const pinnedAt = pinned.indexOf(text)
      if (pinnedAt !== -1) pinned.splice(pinnedAt, 1)
    },
    async unarchiveSession(sessionId) {
      const text = String(sessionId)
      const at = archived.indexOf(text)
      if (at !== -1) archived.splice(at, 1)
    },
    async pinSession(sessionId) {
      const text = String(sessionId)
      if (pinned.includes(text)) return
      if (archived.includes(text)) {
        const error = new Error(`session '${text}' is archived`)
        error.name = 'WorkspaceArchivedSessionPinError'
        throw error
      }
      pinned.unshift(text)
    },
    async unpinSession(sessionId) {
      const text = String(sessionId)
      const at = pinned.indexOf(text)
      if (at !== -1) pinned.splice(at, 1)
    },
  }
  return { registry, workspaces, archived, pinned }
}

/** Provide the fake under the official Cordis service key. */
export function provideFakeHostWorkspaceRegistry(
  ctx: { provide(name: string, value: unknown): void },
  registry: FakeHostWorkspaceRegistry = createFakeHostWorkspaceRegistry().registry,
): FakeHostWorkspaceRegistry {
  ctx.provide('workspaceRegistry', registry)
  return registry
}
