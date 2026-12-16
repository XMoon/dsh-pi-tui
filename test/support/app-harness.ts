/**
 * Test harness: a TuiApp with the Direct Host-file port pre-wired (the
 * fallback-only seam: fd forced absent so the bounded scan is what the
 * completion exercises). Mirrors the other headless suites' startApp.
 * @module @xmoon76/dsh-pi-tui/test/support/app-harness
 */

import { onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import WorkspaceFiles from '@deepseek-ai/dsh-api-workspace-files'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from './virtual-terminal.ts'
import { createPiTuiHostFileReferenceRuntime } from '../../src/runtime/remote/pi-tui-file-reference-host-bridge.ts'
import { suggestPathArgument } from '../../src/tui/file-completion/path-argument.ts'
import type { HostFilePort, HostFileScope } from '../../src/runtime/host-file-port.ts'

/** Real published workspace file operations over a test-owned Host context.
 * This fixture never resolves a Session address: only root-scoped list/search
 * are exercised. The test lifecycle owns all provider resources. */
export function workspaceFileFixture(): Pick<WorkspaceFiles, 'list' | 'search'> {
  const ctx = new Context()
  let files: Promise<WorkspaceFiles> | undefined
  onTestFinished(async () => {
    try { await files } finally { await ctx.fiber.dispose() }
  })
  const resolve = () => files ??= (async () => {
    await ctx.plugin(LocalFileSystem)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(TypertRegistry)
    return new WorkspaceFiles(ctx, WorkspaceFiles.Config({ nativeOpen: false } as Parameters<typeof WorkspaceFiles.Config>[0]))
  })()
  return {
    list: async (...args) => (await resolve()).list(...args),
    search: async (...args) => (await resolve()).search(...args),
  }
}

/** The fixture's ONE confirmed Host Workspace identity (the scope a
 *  sessionless surface uses after the Host signed the Workspace). */
const HARNESS_WORKSPACE_ID = 'workspace-harness'

/** A Host-file port over the shared Host file-reference runtime (fd forced
 *  absent so the bounded scan is what explicit-path completion exercises). */
function hostPort(cwd: string): HostFilePort {
  const workspaceFiles = workspaceFileFixture()
  const runtime = createPiTuiHostFileReferenceRuntime({
    workspaceFiles: () => workspaceFiles,
    agentFor: () => undefined,
    official: () => undefined,
    fdPath: null,
    workspaces: () => ({
      get: (id: string) => id === HARNESS_WORKSPACE_ID ? { path: cwd } : undefined,
    }),
  })
  return {
    listReferences(scope, query, options) {
      const signal = options?.signal ?? new AbortController().signal
      signal.throwIfAborted()
      if (scope.kind === 'workspace' && scope.workspaceId !== undefined) {
        return runtime.listWorkspace(scope.workspaceId, query, signal)
      }
      return Promise.resolve({ kind: 'unavailable', reason: 'no workspace' })
    },
    resolveReference: async (_scope, _path, options) => {
      options?.signal?.throwIfAborted()
      return { kind: 'unavailable', reason: 'not supported' }
    },
    canonicalizeMentions: async (_scope, text) => text,
  }
}

function hostScope(): HostFileScope {
  return { kind: 'workspace', workspaceId: HARNESS_WORKSPACE_ID, selectionRevision: 1 }
}

export function startApp(cwd: string): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onCancel: () => {},
  })
  app.setCommandCompletions([], cwd, hostPort(cwd), undefined, hostScope())
  app.start()
  return { vt, app }
}

/** Start the app with one path-argument command (the same shape commands.ts
 * installs — the convergence headless flows drive both /image and /attach). */
export function startImageApp(cwd: string, commandName: 'image' | 'attach' = 'image'): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onCancel: () => {},
  })
  app.setCommandCompletions(
    [{ name: commandName, description: commandName === 'attach' ? 'Attach a file' : 'Attach an image file', getArgumentCompletions: (arg: string) => suggestPathArgument(arg, cwd) }],
    cwd,
    hostPort(cwd),
    undefined,
    hostScope(),
  )
  app.start()
  return { vt, app }
}
