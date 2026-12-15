/**
 * The OFFICIAL Host Workspace file search the sessionless `@file` surface uses
 * (M6-1/F5-B).
 *
 * DSH 0.3.0 no longer exports the `@deepseek-ai/dsh-file-reference-local/search`
 * `WorkspaceFileSearch` primitive. The supported replacement is the official
 * Host `workspaceFiles` Remote service's packaged-ripgrep `search`, which this
 * module wraps: the official service owns traversal, matching, ranking,
 * ignore/exclusion policy and the result cap. This module performs no matching
 * or ranking of its own beyond the fixed result cap (`20`) the surface shows.
 *
 * The Direct in-process adapter and the Remote Host bridge both use this ONE
 * helper, so the two backends share the same discovery semantics. It is NOT the
 * retired Direct `fd`/`fdfind` scanner: no finder process, no custom ranking,
 * no broadened path syntax.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/direct/file-completion/official-workspace-search
 */

import type { HostFileCandidate } from '../../host-file-port.ts'

/** The fixed result cap the sessionless surface shows (preserves the prior default). */
const OFFICIAL_FILE_SEARCH_MAX_RESULTS = 20

/** The official Host `workspaceFiles` faces this helper consumes: `search`
 *  for a typed query and `list` for the bare continuation of the scope root. */
export interface OfficialWorkspaceSearchBackend {
  /** Read one Workspace directory's direct entries (the empty-query face). */
  list?(
    scope: { readonly workspaceRoot: string },
    path: string,
    signal: AbortSignal,
  ): Promise<{
    readonly path: string
    readonly entries: readonly { readonly name: string; readonly type: string }[]
  }>
  search(
    scope: { readonly workspaceRoot: string },
    request: {
      readonly query: string
      readonly excludedPaths: readonly string[]
      readonly includeHidden: boolean
      readonly respectGitignore: boolean
    },
    signal: AbortSignal,
  ): Promise<{ readonly matches: readonly { readonly path: string; readonly type: string }[] }>
}

/** One Workspace identity plus the canonical root the registry resolved. */
export interface OfficialWorkspaceSearchRoot {
  readonly workspaceId: string
  readonly path: string
}

function candidateKind(type: string): HostFileCandidate['kind'] | undefined {
  return type === 'file' ? 'file' : type === 'directory' ? 'directory' : undefined
}

/**
 * The official-search wrapper shared by the Direct adapter and the Remote Host
 * bridge. One instance per owning Host row (or Direct runner); it holds no
 * resident index of its own — the official service owns the search.
 */
export class OfficialWorkspaceSearchPool {
  constructor(private readonly backend: OfficialWorkspaceSearchBackend | undefined) {}

  /**
   * Run ONE official workspace query against the registry-resolved root.
   * `signal` cancels only this caller's wait. A missing backend is an explicit
   * unavailable capability, never a silent empty result.
   */
  async list(
    root: OfficialWorkspaceSearchRoot,
    query: string,
    signal: AbortSignal,
  ): Promise<readonly HostFileCandidate[]> {
    if (this.backend === undefined) throw new Error('the official workspace search backend is unavailable')
    signal.throwIfAborted()
    if (query.trim() === '') {
      // The official search refuses a blank query: the bare `@` continuation
      // is the official scope-root LISTING, never a fabricated empty search.
      if (this.backend.list === undefined) throw new Error('the official workspace listing backend is unavailable')
      const listing = await this.backend.list({ workspaceRoot: root.path }, '', signal)
      signal.throwIfAborted()
      const entries: HostFileCandidate[] = []
      for (const entry of listing.entries) {
        // The bare continuation keeps the search surface's default visibility:
        // hidden entries (VCS metadata included) are not offered.
        if (entry.name.startsWith('.')) continue
        const kind = candidateKind(entry.type)
        if (kind === undefined) continue
        entries.push({ path: entry.name, kind })
        if (entries.length >= OFFICIAL_FILE_SEARCH_MAX_RESULTS) break
      }
      return entries
    }
    const result = await this.backend.search(
      { workspaceRoot: root.path },
      { query, excludedPaths: [], includeHidden: false, respectGitignore: true },
      signal,
    )
    signal.throwIfAborted()
    const candidates: HostFileCandidate[] = []
    for (const match of result.matches) {
      const kind = candidateKind(match.type)
      if (kind === undefined) continue
      candidates.push({ path: match.path, kind })
      if (candidates.length >= OFFICIAL_FILE_SEARCH_MAX_RESULTS) break
    }
    return candidates
  }

  /**
   * The official service performs a fresh search per call and keeps no resident
   * index, so there is nothing to mark stale. Retained for the Host
   * `tool/result` invalidation hook's unchanged call shape.
   */
  invalidateAll(): void {}

  /** Release wrapper state (service/Host disposal). */
  dispose(): void {}
}
