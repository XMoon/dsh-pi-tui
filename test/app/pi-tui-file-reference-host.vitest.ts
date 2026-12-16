/**
 * Contract tests for the private `piTuiFileReferences` Host service
 * (app/host/features/file-reference.ts), its transport-neutral Host
 * bridge (runtime/remote/pi-tui-file-reference-host-bridge.ts) and its
 * handwritten Typert descriptor
 * (runtime/remote/pi-tui-file-reference-contract.ts): ONE invocation
 * descriptor shared by the Host registration and the Client contribution, the
 * explicit registration/withdrawal lifetime, and the Host facts the method
 * resolves (Session→Agent, the official provider, the scoped Host scanner).
 *
 * @module @xmoon76/dsh-pi-tui/pi-tui-file-reference-host.test
 */

import { workspaceFileFixture } from '../support/app-harness.ts'
import assert from 'node:assert/strict'
import { test, onTestFinished } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import {
  PI_TUI_FILE_REFERENCES_LIST_WORKSPACE,
} from '../../src/runtime/remote/pi-tui-file-reference-contract.ts'
import {
  PI_TUI_HOST_CONTRIBUTION,
} from '../../src/runtime/remote/pi-tui-remote-contribution.ts'
import {
  PiTuiFileReferenceHostService,
  type FileReferencesServiceLike,
  type PiTuiFileReferenceHostDeps,
} from '../../src/app/host/features/file-reference.ts'
import { HostDiscoveryDriver as DirectHostDiscoveryDriver } from '../../src/runtime/remote/file-completion/host-discovery.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

const abort = new AbortController().signal
const WORKSPACE_EXCLUDED_PATHS: readonly string[] = [
  '.git', 'node_modules', 'dist', 'build', 'out', 'coverage', 'target',
  '.next', '.nuxt', '.turbo', '.venv', '__pycache__', '.pytest_cache',
  '.mypy_cache', '.gradle',
]

/** A recording official Workspace registry stand-in: `get` is the ONLY
 *  identity/path authority the sessionless verb consults. */
interface RecordingWorkspaceRegistry {
  get(id: string): { readonly path: string } | undefined
  readonly calls: string[]
  /** Make every read AFTER the first answer with `value` (the scan's
   *  post-read re-check), so a registry change during a scan is observable. */
  setResultAfterFirst(value: { readonly path: string } | undefined): void
}

function workspaceRegistry(initial: { readonly path: string } | undefined): RecordingWorkspaceRegistry {
  let pending: { readonly path: string } | undefined
  let hasPending = false
  return {
    calls: [],
    get(id) {
      this.calls.push(id)
      if (!hasPending || this.calls.length === 1) return initial
      hasPending = false
      return pending
    },
    setResultAfterFirst(value) {
      pending = value
      hasPending = true
    },
  }
}

/** The Host facts one service instance answers with, over a temp workspace. */
function hostDeps(
  life: TestLifecycle,
  files: Record<string, string>,
  options: {
    readonly officialItems?: readonly { path: string; kind: 'file' | 'directory' }[]
    readonly officialAbsent?: boolean
    readonly workspaceFiles?: () => Pick<WorkspaceFiles, 'list' | 'search'> | undefined
  } = {},
): PiTuiFileReferenceHostDeps & {
  readonly root: string
  readonly officialCalls: string[]
  readonly agentCalls: string[]
  readonly registry: RecordingWorkspaceRegistry
  readonly filesService: Pick<WorkspaceFiles, 'list' | 'search'>
} {
  const root = life.tempDir('dsh-hfrh-')
  const registry = workspaceRegistry({ path: root })
  for (const [relative, content] of Object.entries(files)) {
    const path = join(root, relative)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  const filesService = workspaceFileFixture()
  const officialCalls: string[] = []
  const agentCalls: string[] = []
  const official: FileReferencesServiceLike = {
    list: async (_agent, query) => {
      officialCalls.push(query)
      return options.officialItems ?? []
    },
  }
  return {
    root,
    officialCalls,
    agentCalls,
    registry,
    filesService,
    agentFor: sessionId => {
      agentCalls.push(sessionId)
      return sessionId === 'session-live' ? { session: { header: { cwd: root } } } : undefined
    },
    official: () => options.officialAbsent === true ? undefined : official,
    fdPath: null,
    workspaces: () => registry,
    workspaceFiles: options.workspaceFiles ?? (() => filesService),
  }
}

/** Mount a Host Context with the real Typert registry (the service's Host
 * prerequisite) and construct the private Host service over it. */
async function mountService(deps: PiTuiFileReferenceHostDeps, remoteInvocation?: unknown): Promise<{
  readonly service: PiTuiFileReferenceHostService
  readonly ctx: Context
}> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(TypertRegistry)
  if (remoteInvocation !== undefined) Object.defineProperty(ctx, 'invocation', { configurable: true, value: remoteInvocation })
  const service = new PiTuiFileReferenceHostService(ctx, deps)
  return { service, ctx }
}

function ownerInvocation(signal = new AbortController().signal): unknown {
  return { peer: { id: 'peer-owner', principal: { kind: 'owner' }, signal }, signal }
}

test('the composition registers the endpoint in its OWN fiber and disposal withdraws it', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, {})
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(TypertRegistry)
  // The built-in PiTui Host Runtime owns the package contribution; this
  // fixture reproduces its two independent fibers (contribution + service row).
  const contribution = ctx.inject(['typert'], contributionCtx => {
    contributionCtx.effect(
      () => contributionCtx.typert.register(PI_TUI_HOST_CONTRIBUTION),
      'pi-tui-private-remote-host-test',
    )
  })
  await contribution
  for (const name of ['list', 'listWorkspace']) {
    const registered = ctx.typert.local.get(`piTuiFileReferences/${name}`)
    assert.ok(registered)
    assert.ok(registered.parameters.every(parameter => parameter.codec.mode === 'strict'))
    assert.equal(registered.result.mode, 'strict')
  }
  const service = ctx.inject(PiTuiFileReferenceHostService.inject, pluginCtx => {
    new PiTuiFileReferenceHostService(pluginCtx, deps)
  })
  await service
  assert.equal(ctx.typert.local.get('piTuiFileReferences/list')?.id,
    '@xmoon76/dsh-pi-tui#piTuiFileReferences/list',
    'the strict descriptor is registered on the Host')
  await service.dispose()
  assert.equal(ctx.typert.local.get('piTuiFileReferences/list')?.id,
    '@xmoon76/dsh-pi-tui#piTuiFileReferences/list',
    'disposing the service row alone leaves the package contribution registered')
  await contribution.dispose()
  assert.equal(ctx.typert.local.get('piTuiFileReferences/list'), undefined,
    'unloading the composition withdraws the endpoint with its fiber')
  await ctx.fiber.dispose()
})

test('the Host service delegates a BARE query to the official provider and answers its order verbatim', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const items = [{ path: 'host/only.ts', kind: 'file' as const }]
  const deps = hostDeps(life, { 'src/utility.ts': 'x' }, { officialItems: items })
  const { service, ctx } = await mountService(deps)
  assert.deepEqual(await service.list('session-live', 'uti', abort), { kind: 'ok', items })
  assert.deepEqual(deps.officialCalls, ['uti'], 'the official provider owns the bare route')
  // An unresolvable Session is unavailable — the official provider is never asked.
  const missing = await service.list('no-such-session', 'uti', abort)
  assert.equal(missing.kind, 'unavailable')
  assert.deepEqual(deps.officialCalls, ['uti'])
  await ctx.fiber.dispose()
})

test('the Host service reports an unmounted official provider as unavailable for a bare query', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, {}, { officialAbsent: true })
  const { service, ctx } = await mountService(deps)
  const result = await service.list('session-live', 'foo', abort)
  assert.equal(result.kind, 'unavailable')
  await ctx.fiber.dispose()
})

test('the Host service cancellation rejects before any Host fact is read', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, {})
  const { service, ctx } = await mountService(deps)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(service.list('session-live', 'foo', controller.signal), /aborted/u)
  assert.deepEqual(deps.officialCalls, [])
  await ctx.fiber.dispose()
})

test('workspace wire codecs reject malformed results and invalid identities', () => {
  // The strict decoders reject a malformed wire result at the boundary.
  assert.equal(PI_TUI_FILE_REFERENCES_LIST_WORKSPACE.result.mode, 'strict')
  const decode = PI_TUI_FILE_REFERENCES_LIST_WORKSPACE.result.create().parse as (value: unknown) => unknown
  assert.throws(() => decode({ kind: 'ok', items: [{ path: 1 }] }), /candidate/u)
  assert.throws(() => decode({ kind: 'unavailable' }), /reason/u)
  assert.throws(() => decode({ kind: 'ok', items: 'nope' }), /ok\(items\)/u)
  // The workspaceId parameter rejects an EMPTY id at the WIRE boundary (plan
  // §4.2) — never a fabricated id reaching the Host business layer.
  const parameter = PI_TUI_FILE_REFERENCES_LIST_WORKSPACE.parameters[0]!
  const workspaceId = (parameter.codec as { create: () => { parse: (value: unknown) => string } }).create().parse
  assert.throws(() => workspaceId(''), /non-empty Workspace id/u)
  assert.throws(() => workspaceId(42 as unknown), /must be a string/u)
  assert.equal(workspaceId('workspace-9'), 'workspace-9')
})

test('listWorkspace refuses without an Owner invocation BEFORE any registry read', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, { 'a.ts': 'x' })
  for (const invocation of [undefined, { peer: { id: 'viewer', principal: { kind: 'viewer' }, signal: abort }, signal: abort }]) {
    const { service, ctx } = await mountService(deps, invocation)
    // BOTH routes refuse identically: the bare query AND an explicit path scope.
    for (const query of ['a', '../outside/', '/abs/path/']) {
      const result = await service.listWorkspace('workspace-a', query, abort)
      assert.equal(result.kind, 'unavailable', 'only the authenticated Owner peer may read Host workspace files')
    }
    assert.deepEqual(deps.registry.calls, [], 'a non-Owner request never touches the registry')
    await ctx.fiber.dispose()
  }
})

test('listWorkspace answers the OFFICIAL workspace search for the registered id, without an Agent', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  let recorded: Pick<WorkspaceFiles, 'list' | 'search'> | undefined
  const deps = hostDeps(life, {
    'src/deep.ts': 'x',
    '.hidden-deep.ts': 'x',
    'node_modules/deep.ts': 'x',
    'README.md': 'x',
  }, { workspaceFiles: () => recorded })
  const realFiles = deps.filesService
  const calls: Array<{
    readonly op: 'list' | 'search'
    readonly scope: Record<string, unknown>
    readonly path?: string
    readonly request?: Record<string, unknown>
    readonly signal: AbortSignal
  }> = []
  recorded = {
    list: async (scope, path, signal) => {
      calls.push({ op: 'list', scope: scope as unknown as Record<string, unknown>, path, signal })
      return await realFiles.list(scope, path, signal)
    },
    search: async (scope, request, signal) => {
      calls.push({
        op: 'search',
        scope: scope as unknown as Record<string, unknown>,
        request: request as unknown as Record<string, unknown>,
        signal,
      })
      return await realFiles.search(scope, request, signal)
    },
  }
  const { service, ctx } = await mountService(deps, ownerInvocation())
  const caller = new AbortController()
  try {
    const result = await service.listWorkspace('workspace-a', 'deep', caller.signal)
    assert.equal(result.kind, 'ok')
    if (result.kind === 'ok') {
      assert.deepEqual(result.items, [{ path: 'src/deep.ts', kind: 'file' }])
    }
    const searchCall = calls[0]!
    assert.equal(searchCall.op, 'search')
    assert.deepEqual(searchCall.scope, { workspaceRoot: deps.root }, 'the direct Host scope carries only the registry workspaceRoot')
    assert.equal(Object.hasOwn(searchCall.scope, 'sessionId'), false, 'no fake Session id is passed to WorkspaceFiles.search')
    assert.deepEqual(searchCall.request, {
      query: 'deep',
      includeHidden: false,
      excludedPaths: WORKSPACE_EXCLUDED_PATHS,
      respectGitignore: false,
    })
    assert.equal(searchCall.signal.aborted, false)
    caller.abort()
    assert.equal(searchCall.signal.aborted, true, 'caller cancellation propagates to WorkspaceFiles.search')

    // The official default exclusions apply: a bare query never sees
    // node_modules, and the official result limit is 20.
    const bare = await service.listWorkspace('workspace-a', '', abort)
    assert.equal(bare.kind, 'ok')
    if (bare.kind === 'ok') {
      assert.ok(bare.items.length <= 20)
      assert.ok(bare.items.some(item => item.path === 'README.md' && item.kind === 'file'))
      assert.ok(bare.items.some(item => item.path === 'src' && item.kind === 'directory'))
      assert.ok(bare.items.every(item => !item.path.startsWith('node_modules/') && item.path !== 'node_modules'))
      assert.ok(bare.items.every(item => !item.path.startsWith('.')))
    }
    const listCall = calls[1]!
    assert.equal(listCall.op, 'list')
    assert.deepEqual(listCall.scope, { workspaceRoot: deps.root })
    assert.equal(listCall.path, '.', 'an empty bare query lists the registered root as "."')
    assert.equal(listCall.signal.aborted, false)

    const hidden = await service.listWorkspace('workspace-a', '.hidden', abort)
    assert.equal(hidden.kind, 'ok')
    if (hidden.kind === 'ok') {
      assert.ok(hidden.items.some(item => item.path === '.hidden-deep.ts' && item.kind === 'file'),
        'a dot-prefixed query enables hidden matches')
    }
    const hiddenCall = calls[2]!
    assert.equal(hiddenCall.op, 'search')
    assert.equal((hiddenCall.request as { includeHidden?: unknown }).includeHidden, true)
    assert.deepEqual(deps.officialCalls, [], 'the workspace bare route is not the Session official provider either')
    assert.deepEqual(deps.agentCalls, [], 'workspace discovery creates or reads no Session Agent')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('listWorkspace bounds and classifies official root list/search outcomes and refusals', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const calls: Array<Record<string, any>> = []
  let listResult: any
  let searchResult: any
  let listError: Error | undefined
  let searchError: Error | undefined
  const stub: Pick<WorkspaceFiles, 'list' | 'search'> = {
    list: async (scope, path, signal) => {
      calls.push({ op: 'list', scope, path, signal })
      if (listError !== undefined) throw listError
      return listResult
    },
    search: async (scope, request, signal) => {
      calls.push({ op: 'search', scope, request, signal })
      if (searchError !== undefined) throw searchError
      return searchResult
    },
  }
  let currentFiles: Pick<WorkspaceFiles, 'list' | 'search'> | undefined = stub
  const deps = hostDeps(life, {}, { workspaceFiles: () => currentFiles })
  const { service, ctx } = await mountService(deps, ownerInvocation())
  try {
    const entries = [
      { name: 'dir-z', type: 'directory' },
      { name: 'file-a', type: 'file' },
      { name: '.hidden-file', type: 'file' },
      { name: 'node_modules', type: 'directory' },
      { name: 'dist', type: 'directory' },
      { name: 'other', type: 'other' },
      ...Array.from({ length: 25 }, (_value, index) => ({
        name: `entry-${String(index).padStart(2, '0')}.ts`,
        type: 'file',
      })),
    ]
    const expected = entries
      .filter(entry => !entry.name.startsWith('.')
        && !(entry.type === 'directory' && WORKSPACE_EXCLUDED_PATHS.includes(entry.name))
        && (entry.type === 'file' || entry.type === 'directory'))
      .slice(0, 20)
      .map(entry => ({ path: entry.name, kind: entry.type }))
    listResult = { path: '', entries, truncated: false }
    const capped = await service.listWorkspace('workspace-a', '', abort)
    assert.equal(capped.kind, 'ok')
    if (capped.kind === 'ok') assert.deepEqual(capped.items, expected, 'list keeps order and caps at 20 admissible entries')

    listResult = { path: '', entries: [{ name: 'only.ts', type: 'file' }, { name: 'node_modules', type: 'directory' }], truncated: true }
    const incompleteList = await service.listWorkspace('workspace-a', '', abort)
    assert.equal(incompleteList.kind, 'unavailable', 'a truncated listing with fewer than 20 admissible entries is not an authoritative empty/capped answer')

    listResult = {
      path: '',
      entries: Array.from({ length: 20 }, (_value, index) => ({ name: `n-${String(index)}.ts`, type: 'file' })),
      truncated: true,
    }
    const validTruncated = await service.listWorkspace('workspace-a', '', abort)
    assert.equal(validTruncated.kind, 'ok', 'official truncation is a valid capped suggestion list when 20 entries are present')
    if (validTruncated.kind === 'ok') assert.equal(validTruncated.items.length, 20)

    searchResult = { matches: [{ path: 'a.ts', type: 'file' }], truncated: false, incomplete: true }
    const incompleteSearch = await service.listWorkspace('workspace-a', 'x', abort)
    assert.equal(incompleteSearch.kind, 'unavailable', 'an incomplete search is unavailable, not a proved empty result')
    const searchCall = calls.at(-1)!
    assert.equal(searchCall.op, 'search')
    assert.deepEqual(searchCall.scope, { workspaceRoot: deps.root })
    assert.deepEqual(searchCall.request, {
      query: 'x',
      includeHidden: false,
      excludedPaths: WORKSPACE_EXCLUDED_PATHS,
      respectGitignore: false,
    })
    assert.equal(searchCall.signal.aborted, false)

    const matches = [
      { path: 'first.ts', type: 'file' },
      { path: 'folder', type: 'directory' },
      { path: 'other', type: 'other' },
      ...Array.from({ length: 22 }, (_value, index) => ({ path: `m-${String(index)}.ts`, type: 'file' })),
    ]
    searchResult = { matches, truncated: false, incomplete: false }
    const searched = await service.listWorkspace('workspace-a', 'x', abort)
    assert.equal(searched.kind, 'ok')
    if (searched.kind === 'ok') {
      assert.deepEqual(searched.items, matches
        .filter(match => match.type === 'file' || match.type === 'directory')
        .slice(0, 20)
        .map(match => ({ path: match.path, kind: match.type })))
    }

    listError = new Error('list failed')
    searchError = new Error('search failed')
    assert.equal((await service.listWorkspace('workspace-a', '', abort)).kind, 'unavailable')
    assert.equal((await service.listWorkspace('workspace-a', 'x', abort)).kind, 'unavailable')
    listError = undefined
    searchError = undefined

    currentFiles = undefined
    assert.equal((await service.listWorkspace('workspace-a', '', abort)).kind, 'unavailable')
    currentFiles = stub

    const preAborted = new AbortController()
    preAborted.abort()
    const registryReads = deps.registry.calls.length
    await assert.rejects(service.listWorkspace('workspace-a', '', preAborted.signal), /aborted/u)
    assert.equal(deps.registry.calls.length, registryReads, 'a pre-aborted workspace query never reads the registry')

    const listController = new AbortController()
    stub.list = async (scope, path, signal) => {
      calls.push({ op: 'list', scope, path, signal })
      listController.abort()
      return { path: '', entries: [{ name: 'x.ts', type: 'file' }], truncated: false }
    }
    await assert.rejects(service.listWorkspace('workspace-a', '', listController.signal), /aborted/u)
    assert.ok(calls.at(-1)?.signal instanceof AbortSignal)
    assert.equal(calls.at(-1)?.signal.aborted, true, 'the list signal aborts with the caller')

    const searchController = new AbortController()
    stub.search = async (scope, request, signal) => {
      calls.push({ op: 'search', scope, request, signal })
      searchController.abort()
      return { matches: [{ path: 'a.ts', type: 'file' }], truncated: false, incomplete: false }
    }
    await assert.rejects(service.listWorkspace('workspace-a', 'x', searchController.signal), /aborted/u)
    assert.ok(calls.at(-1)?.signal instanceof AbortSignal)
    assert.equal(calls.at(-1)?.signal.aborted, true, 'the search signal aborts with the caller')

    assert.deepEqual(deps.agentCalls, [], 'workspace discovery never resolves or creates a Session Agent')
    assert.deepEqual(deps.officialCalls, [], 'workspace discovery never calls the Session official provider')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('listWorkspace rejects an unregistered WorkspaceId as unavailable (never ok([]))', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, {})
  const registry = deps.registry
  const { service, ctx } = await mountService(deps, ownerInvocation())
  try {
    // The fixture answers the first read only; the scan's post-read re-check
    // then finds the registration gone.
    registry.setResultAfterFirst(undefined)
    const result = await service.listWorkspace('workspace-gone', 'a', abort)
    assert.equal(result.kind, 'unavailable')
    assert.deepEqual(registry.calls, ['workspace-gone', 'workspace-gone'])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('listWorkspace withdraws an answer whose Workspace changed during the scan', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, { 'a.ts': 'x' })
  const { service, ctx } = await mountService(deps, ownerInvocation())
  try {
    deps.registry.setResultAfterFirst({ path: join(deps.root, 'elsewhere') })
    const result = await service.listWorkspace('workspace-a', 'a', abort)
    assert.equal(result.kind, 'unavailable', 'a replaced root during the scan never returns the old candidates')
    assert.deepEqual(deps.registry.calls, ['workspace-a', 'workspace-a'])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('listWorkspace rejects an EMPTY WorkspaceId before any registry lookup', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, {})
  const { service, ctx } = await mountService(deps, ownerInvocation())
  try {
    const result = await service.listWorkspace('', 'a', abort)
    assert.equal(result.kind, 'unavailable')
    assert.deepEqual(deps.registry.calls, [], 'an empty id never reaches the registry')
  } finally {
    await ctx.fiber.dispose()
  }
})

/** Spy the PRODUCTION Host discovery driver through its prototype. The saved
 *  originals are NOT bound: `original.call(this, …)` keeps the real receiver,
 *  and teardown restores the SAME function identities. */
interface SpyableDiscoveryDriver {
  find(baseDir: string, term: string, signal: AbortSignal): Promise<readonly unknown[] | null>
  listDirectory(baseDir: string, relativeDir: string, signal: AbortSignal): Promise<readonly unknown[] | null>
}

function spyDriver(calls: string[], onList?: () => void): () => void {
  const target = DirectHostDiscoveryDriver.prototype as unknown as SpyableDiscoveryDriver
  const originalFind = target.find
  const originalList = target.listDirectory
  target.find = function (baseDir, term, signal) {
    calls.push(`find:${baseDir}:${term}`)
    return originalFind.call(this, baseDir, term, signal)
  }
  target.listDirectory = function (baseDir, relativeDir, signal) {
    calls.push(`list:${baseDir}:${relativeDir}`)
    onList?.()
    return originalList.call(this, baseDir, relativeDir, signal)
  }
  return () => {
    target.find = originalFind
    target.listDirectory = originalList
  }
}

test('listWorkspace answers an EXPLICIT scope through the shared Host scanner, never the official provider', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, { 'src/deep/utility.ts': 'x', 'src/top.ts': 'x' })
  const { service, ctx } = await mountService(deps, ownerInvocation())
  try {
    assert.deepEqual(await service.listWorkspace('workspace-a', 'src/deep/uti', abort),
      { kind: 'ok', items: [{ path: 'src/deep/utility.ts', kind: 'file' }] })
    assert.deepEqual(deps.officialCalls, [], 'an explicit workspace scope never consults the official provider')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('listWorkspace enumerates an explicit parent scope OUTSIDE the registered root', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, { 'inside.ts': 'x' })
  // A sibling directory next to the registry root: `../<sibling>/` from the
  // root must enumerate it, keeping the user-typed `../` prefix.
  const sibling = life.tempDir('dsh-hfrh-sibling-')
  writeFileSync(join(sibling, 'sib.ts'), 'x')
  const { service, ctx } = await mountService(deps, ownerInvocation())
  try {
    assert.deepEqual(await service.listWorkspace('workspace-a', `../${basename(sibling)}/`, abort),
      { kind: 'ok', items: [{ path: `../${basename(sibling)}/sib.ts`, kind: 'file' }] })
  } finally {
    await ctx.fiber.dispose()
  }
})

test('listWorkspace withdraws an EXPLICIT answer whose Workspace changed during the scan', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, { 'src/a.ts': 'x' })
  const { service, ctx } = await mountService(deps, ownerInvocation())
  try {
    deps.registry.setResultAfterFirst({ path: join(deps.root, 'elsewhere') })
    const result = await service.listWorkspace('workspace-a', 'src/', abort)
    assert.equal(result.kind, 'unavailable', 'a replaced root during an explicit scan never returns the old candidates')
    assert.deepEqual(deps.registry.calls, ['workspace-a', 'workspace-a'])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('listWorkspace honors an abort that fires mid explicit-scope read', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, { 'src/a.ts': 'x' })
  const { service, ctx } = await mountService(deps, ownerInvocation())
  const controller = new AbortController()
  const calls: string[] = []
  const restore = spyDriver(calls, () => controller.abort())
  try {
    await assert.rejects(service.listWorkspace('workspace-a', 'src/', controller.signal), /aborted/u)
    assert.ok(calls.some(entry => entry.startsWith('list:')), 'the scoped route entered the Host driver before the abort')
  } finally {
    restore()
    await ctx.fiber.dispose()
  }
})

test('a BARE workspace query stays on the official WorkspaceFileSearch and never enters the Host scanner', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, { 'src/a.ts': 'x' })
  const { service, ctx } = await mountService(deps, ownerInvocation())
  const calls: string[] = []
  const restore = spyDriver(calls)
  try {
    assert.deepEqual(await service.listWorkspace('workspace-a', 'a', abort),
      { kind: 'ok', items: [{ path: 'src/a.ts', kind: 'file' }] })
    assert.deepEqual(calls, [], 'a bare workspace query never enters the scoped discovery driver')
    assert.deepEqual(deps.officialCalls, [], 'the workspace bare route is not the Session official provider either')
  } finally {
    restore()
    await ctx.fiber.dispose()
  }
})
