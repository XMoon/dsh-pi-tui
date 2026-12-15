/**
 * The Remote Host-side bridge for the private `piTuiFileReferences` endpoints
 * (TS8-HF1; M6-1/F5-B adds the sessionless Workspace verb): a
 * CONSTRUCTION/ADAPTATION seam ONLY.
 *
 * Session references delegate to the official live Agent provider; explicit
 * path navigation uses the Host scanner. Sessionless bare queries use the
 * official WorkspaceFiles service with the registry-derived workspace root.
 * No Session or Agent is created for workspace discovery.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-file-reference-host-bridge
 */

import { accessSync, constants, statSync } from 'node:fs'
import {
  HostDiscoveryDriver,
  hostPathQueryEnvironment,
} from './file-completion/host-discovery.ts'
import type { WorkspaceFiles, WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import {
  isExplicitHostFileQuery,
  listPiTuiExplicitHostFileReferences,
  listPiTuiHostFileReferences,
  type FileReferencesServiceLike,
  type LiveAgentLike,
  type WorkingDirectoryServiceLike,
} from './host-file-augmentation.ts'
import type { HostFileListResult } from '../host-file-port.ts'

export type { FileReferencesServiceLike, LiveAgentLike, WorkingDirectoryServiceLike } from './host-file-augmentation.ts'

/** The official Host `workspaceRegistry` subset this bridge consults: the ONLY
 *  Workspace identity/path authority (no local shadow registry). */
export interface WorkspaceRegistryPort {
  get(id: string): { readonly path: string } | undefined
}

/** The Host facts the bridge answers with. The composition supplies them from
 * the running Host Context; no Client fact participates. */
export interface PiTuiHostFileReferenceBridgeDeps {
  /** The exact live Host Agent for one Session identity (undefined when gone). */
  readonly agentFor: (sessionId: string) => LiveAgentLike | undefined
  /** The official Host file-reference provider (undefined while unmounted). */
  readonly official: () => FileReferencesServiceLike | undefined
  /** The Host's fd/fdfind executable for the scoped discovery: `undefined`
   *  probes the Host PATH, `null` forces the bounded fallback (deterministic
   *  tests), a string pins one finder. */
  readonly fdPath?: string | null | undefined
  /** The Host Session directory owner (`ctx.workingDirectory`): the scoped
   *  discovery resolves the Host Agent's EFFECTIVE directory through it.
   *  Absent = the immutable header cwd remains the scope read. */
  readonly workingDirectory?: () => WorkingDirectoryServiceLike | undefined
  /** The official Host Workspace registry: the sessionless discovery's ONLY
   *  identity/path authority (resolved PER REQUEST). */
  readonly workspaces: () => WorkspaceRegistryPort | undefined
  readonly workspaceFiles?: () => Pick<WorkspaceFiles, 'list' | 'search'> | undefined
}

/** The private Remote methods' Host-side implementation. */
export interface PiTuiHostFileReferenceRuntime {
  list(sessionId: string, query: string, signal: AbortSignal): Promise<HostFileListResult>
  listWorkspace(workspaceId: string, query: string, signal: AbortSignal): Promise<HostFileListResult>
}

/**
 * Bind the private Remote methods to the Host-scoped completion authority.
 * The Host finder is resolved ONCE for the runtime's lifetime (it is a pure
 * PATH pin; a later PATH change is not a Host completion fact).
 */
export function createPiTuiHostFileReferenceRuntime(
  deps: PiTuiHostFileReferenceBridgeDeps,
): PiTuiHostFileReferenceRuntime {
  const driver = new HostDiscoveryDriver(deps.fdPath)
  const environment = hostPathQueryEnvironment()
  return {
    async list(sessionId, query, signal) {
      signal.throwIfAborted()
      const agent = deps.agentFor(sessionId)
      if (agent === undefined) {
        return { kind: 'unavailable', reason: 'the requested Session has no live Host Agent' }
      }
      return await listPiTuiHostFileReferences(agent, query, signal, {
        official: deps.official(),
        driver,
        environment,
        workingDirectory: deps.workingDirectory?.(),
      })
    },
    async listWorkspace(workspaceId, query, signal) {
      signal.throwIfAborted()
      if (workspaceId === '') {
        return { kind: 'unavailable', reason: 'the requested Host Workspace id is empty' }
      }
      const registry = deps.workspaces()
      if (registry === undefined) {
        return { kind: 'unavailable', reason: 'the Host Workspace registry is unavailable' }
      }
      // The registry is the authority and is re-read per request.
      const workspace = registry.get(workspaceId)
      if (workspace === undefined) {
        return { kind: 'unavailable', reason: `Workspace "${workspaceId}" is not registered on the Host` }
      }
      if (!isReadableDirectory(workspace.path)) {
        return { kind: 'unavailable', reason: 'the Host Workspace directory is unreadable' }
      }
      const answer: HostFileListResult = isExplicitHostFileQuery(query, environment)
        ? await listPiTuiExplicitHostFileReferences(workspace.path, query, signal, { driver, environment })
        : await listWorkspaceBare(deps.workspaceFiles?.(), workspace.path, query, signal)
      signal.throwIfAborted()
      // A registry replacement/removal during the scan retires the old answer:
      // the candidate list must belong to the CURRENT id AND the same path.
      const current = deps.workspaces()?.get(workspaceId)
      if (current === undefined || current.path !== workspace.path) {
        return { kind: 'unavailable', reason: 'the Host Workspace changed during discovery' }
      }
      return answer
    },
  }
}

/** The Host Workspace root must be a readable directory BEFORE an official
 *  search runs: an unreadable root is an unavailable capability, never the
 *  authoritative empty `ok([])` of a successful enumeration. */
function isReadableDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory() && accessSync(path, constants.R_OK | constants.X_OK) === undefined
  } catch {
    return false
  }
}


const WORKSPACE_EXCLUDED_PATHS = [
  '.git', 'node_modules', 'dist', 'build', 'out', 'coverage', 'target',
  '.next', '.nuxt', '.turbo', '.venv', '__pycache__', '.pytest_cache',
  '.mypy_cache', '.gradle',
]

/** The official list/search Host implementations only consume workspaceRoot.
 * No sessionId is invented: this is a direct Host call, not a Remote lookup. */
async function listWorkspaceBare(
  files: Pick<WorkspaceFiles, 'list' | 'search'> | undefined,
  workspaceRoot: string,
  query: string,
  signal: AbortSignal,
): Promise<HostFileListResult> {
  if (files === undefined) return { kind: 'unavailable', reason: 'the Host workspace file service is unavailable' }
  const scope = { workspaceRoot } as WorkspaceFileScope
  const includeHidden = query.startsWith('.')
  try {
    const matches = query.trim() === ''
      ? await files.list(scope, '.', signal).then(result => {
          const entries = result.entries.map(entry => ({ path: entry.name, type: entry.type }))
            .filter(entry => (includeHidden || !entry.path.startsWith('.'))
              && !(entry.type === 'directory' && WORKSPACE_EXCLUDED_PATHS.includes(entry.path)))
          if (result.truncated && entries.filter(entry => entry.type !== 'other').length < 20) {
            throw new Error('incomplete workspace listing')
          }
          return entries
        })
      : await files.search(scope, {
          query, includeHidden, excludedPaths: WORKSPACE_EXCLUDED_PATHS, respectGitignore: false,
        }, signal).then(result => {
          if (result.incomplete) throw new Error('incomplete workspace search')
          return result.matches
        })
    signal.throwIfAborted()
    return {
      kind: 'ok',
      items: matches.flatMap(entry => entry.type === 'file' || entry.type === 'directory'
        ? [{ path: entry.path, kind: entry.type }] : []).slice(0, 20),
    }
  } catch {
    signal.throwIfAborted()
    return { kind: 'unavailable', reason: 'the Host workspace file discovery could not complete' }
  }
}
