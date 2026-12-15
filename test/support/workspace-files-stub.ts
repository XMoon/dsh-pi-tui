/**
 * A REAL filesystem walk standing in for the official packaged-ripgrep
 * `workspaceFiles.search` face used by the Direct sessionless `@` surface:
 * symlinks are not followed, `.git` is pruned and the query matches a
 * candidate NAME (the official search's name-substring rule) unless it names a
 * path. Tests that need the official service's semantics get a deterministic
 * filesystem answer here; the service's own contract owns traversal bounds,
 * ranking and the packaged-ripgrep binary.
 * @module @xmoon76/dsh-pi-tui/test/support/workspace-files-stub
 */

import { readdirSync } from 'node:fs'
import { join } from 'node:path'

export interface WorkspaceFilesSearchRequest {
  readonly query: string
  readonly includeHidden: boolean
}

export const workspaceFilesStub = {
  async list(
    scope: { readonly workspaceRoot: string },
    _path: string,
    signal: AbortSignal,
  ): Promise<{ readonly path: string; readonly entries: readonly { readonly name: string; readonly type: 'file' | 'directory' }[] }> {
    signal.throwIfAborted()
    const entries: Array<{ name: string; type: 'file' | 'directory' }> = []
    for (const entry of readdirSync(scope.workspaceRoot, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      entries.push({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' })
    }
    return { path: '', entries }
  },
  async search(
    scope: { readonly workspaceRoot: string },
    request: WorkspaceFilesSearchRequest,
    signal: AbortSignal,
  ): Promise<{ readonly matches: readonly { readonly path: string; readonly type: 'file' | 'directory' }[] }> {
    signal.throwIfAborted()
    const matches: Array<{ path: string; type: 'file' | 'directory' }> = []
    const needle = request.query.toLowerCase()
    const byPath = request.query.includes('/')
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue
        if (entry.name === '.git' || entry.name === 'node_modules') continue
        if (!request.includeHidden && entry.name.startsWith('.')) continue
        const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
        const type = entry.isDirectory() ? 'directory' as const : 'file' as const
        if ((byPath ? path : entry.name).toLowerCase().includes(needle)) {
          matches.push({ path, type })
        }
        if (entry.isDirectory()) walk(join(dir, entry.name), path)
      }
    }
    walk(scope.workspaceRoot, '')
    return { matches }
  },
}
