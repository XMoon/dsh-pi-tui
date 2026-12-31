/**
 * The pass-scoped official persistence revision authority.
 *
 * The REAL official `@deepseek-ai/dsh-session-persistence-jsonl` plugin is
 * mounted through a real Cordis Loader in a controlled Host Context, so the
 * classifier proves the ACTUAL service registration, provider entry, effective
 * config, package resolution and same-version official package identity.
 * Negatives are separate controlled contexts: a non-official provider, a
 * mismatched app version and a relative root.
 *
 * PRODUCTION PREREQUISITES REPRODUCED
 * - the official installed JSONL persistence package and its official
 *   persistence/session/format seam packages
 * - a real Cordis Loader entry, activation fiber and service registration
 * - the official `PluginPackages` lookup over the real Loader base URL
 *
 * TEST STAND-INS
 * - the app anchor manifest is a test-owned file with the official name and
 *   version
 * - the profile directory and persistence root are disposable test directories
 * - the wrong-owner provider is a deliberately non-official negative
 *
 * DELIBERATELY ABSENT
 * - no OS process restart (this is an in-process composition; the packed smoke
 *   owns real OS processes)
 *
 * @module @xmoon76/dsh-pi-tui/history-search-revision-authority.vitest
 */

import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, vi } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, symbols } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'
import compatMatrix from '../../src/dsh-compat-matrix.json' with { type: 'json' }
import {
  captureHistoryRevisionAuthority,
  sourceProofBasis,
  type HistoryRevisionAuthority,
  type HistoryRevisionSnapshotLike,
} from '../../src/app/host/features/history-search-revision-authority.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { PiTuiHistorySearchHostService } from '../../src/app/host/features/history-search.ts'
import type {
  HistorySearchPersistenceLike,
  HistorySearchQueryLike,
  HistorySearchSessionsLike,
} from '../../src/app/host/features/history-search.ts'

const PROVIDER_PACKAGE = '@deepseek-ai/dsh-session-persistence-jsonl'
const WORKSPACE_ROOT = fileURLToPath(new URL('../../', import.meta.url))

function authority(root: string, options: {
  readonly codec?: 'none' | 'zstd'
  readonly scopeKey?: string
  readonly current?: boolean
} = {}): HistoryRevisionAuthority {
  const codec = options.codec ?? 'zstd'
  return {
    service: {},
    identity: Symbol('test-authority'),
    scopeKey: options.scopeKey ?? 'a'.repeat(64),
    root,
    codec,
    isCurrent: () => options.current ?? true,
  }
}

function snapshot(overrides: Partial<HistoryRevisionSnapshotLike> = {}): HistoryRevisionSnapshotLike {
  return {
    formatStatus: 'current',
    location: { kind: 'jsonl', path: `${'/root'}/sessions/s1.jsonl.zstd` },
    revision: 'rev-1',
    ...overrides,
  }
}

test('a valid current snapshot yields the exact opaque basis and never reads the source', () => {
  const root = '/root'
  const valid = snapshot()
  assert.deepEqual(sourceProofBasis(authority(root), valid), {
    scopeKey: 'a'.repeat(64),
    sourcePath: '/root/sessions/s1.jsonl.zstd',
    sourceRevision: 'rev-1',
  })
  // The opaque token is preserved literally, including surrounding spaces.
  assert.deepEqual(sourceProofBasis(authority(root), snapshot({ revision: '  rev  ' }))?.sourceRevision, '  rev  ')

  const misses: Array<[string, HistoryRevisionSnapshotLike, HistoryRevisionAuthority]> = [
    ['a non-current format', snapshot({ formatStatus: 'migration-required' }), authority(root)],
    ['an absent format classification', snapshot({ formatStatus: undefined }), authority(root)],
    ['a pending snapshot without location', { revision: 'rev-1' }, authority(root)],
    ['an unknown artifact kind', snapshot({ location: { kind: 'sqlite', path: '/root/sessions/s1.jsonl.zstd' } }), authority(root)],
    ['a non-string revision', snapshot({ revision: 7 }), authority(root)],
    ['an empty revision', snapshot({ revision: '' }), authority(root)],
    ['a relative location', snapshot({ location: { kind: 'jsonl', path: 'sessions/s1.jsonl.zstd' } }), authority(root)],
    ['a path outside the root', snapshot({ location: { kind: 'jsonl', path: '/elsewhere/s1.jsonl.zstd' } }), authority(root)],
    ['a sibling prefix outside the root', snapshot({ location: { kind: 'jsonl', path: '/root-sibling/s1.jsonl.zstd' } }), authority(root)],
    ['the root itself', snapshot({ location: { kind: 'jsonl', path: '/root' } }), authority(root)],
    ['a normalized escape', snapshot({ location: { kind: 'jsonl', path: '/root/../escape.jsonl.zstd' } }), authority(root)],
    ['a wrong codec suffix', snapshot(), authority(root, { codec: 'none' })],
    ['a zstd suffix under none', snapshot({ location: { kind: 'jsonl', path: '/root/s.jsonl.zstd' } }), authority(root, { codec: 'none' })],
    ['a stale authority', snapshot(), authority(root, { current: false })],
  ]
  for (const [label, candidate, current] of misses) {
    assert.equal(sourceProofBasis(current, candidate), undefined, `${label} must not qualify`)
  }

  // The none codec expects exactly the plain JSONL suffix.
  assert.equal(sourceProofBasis(authority(root, { codec: 'none' }), snapshot({
    location: { kind: 'jsonl', path: '/root/sessions/s1.jsonl' },
  }))?.sourcePath, '/root/sessions/s1.jsonl')
})

interface AuthorityFixture {
  readonly ctx: Context
  readonly persistence: object
  readonly entry: { readonly fiber?: { restart(): Promise<void> } }
  readonly anchorManifestPath: string
  dispose(): Promise<void>
}

/** Mount one real or fake provider through a real Loader + PluginPackages. */
async function mountAuthorityFixture(
  life: TestLifecycle,
  options: {
    readonly root: string
    readonly anchorVersion?: string
    readonly provider: 'real' | 'wrong-owner'
    readonly configRoot?: string
  },
): Promise<AuthorityFixture> {
  const workRoot = life.tempDir('dsh-history-q-')
  const anchorDir = join(workRoot, 'anchor')
  mkdirSync(anchorDir, { recursive: true, mode: 0o700 })
  const anchorManifestPath = join(anchorDir, 'package.json')
  writeFileSync(anchorManifestPath, JSON.stringify({
    name: '@deepseek-ai/dsh',
    version: options.anchorVersion ?? compatMatrix.current.upgradeDsh,
  }), { mode: 0o600 })
  // Resolve the official seam packages exactly like the real installed app
  // anchor does, without installing a second copy.
  symlinkSync(join(WORKSPACE_ROOT, 'node_modules'), join(anchorDir, 'node_modules'), 'dir')
  const profileDir = join(workRoot, 'profile')
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })

  let entryName = PROVIDER_PACKAGE
  if (options.provider === 'wrong-owner') {
    const providerDir = join(workRoot, 'wrong-owner')
    mkdirSync(providerDir, { recursive: true, mode: 0o700 })
    const modulePath = join(providerDir, 'provider.mjs')
    writeFileSync(modulePath, [
      'export const name = "wrong-owner"',
      'export function apply(ctx) {',
      '  ctx.provide("sessionPersistence", { identity: Symbol("wrong-owner"), async stat() { return undefined }, async list() { return [] }, async open() { throw new Error("unused") } })',
      '}',
    ].join('\n'), { mode: 0o600 })
    entryName = pathToFileURL(modulePath).href
  }

  const ctx = new Context()
  let disposal: Promise<void> | undefined
  const dispose = () => disposal ??= ctx.fiber.dispose()
  life.defer(dispose)
  await ctx.plugin(Loader, { baseUrl: pathToFileURL(join(WORKSPACE_ROOT, 'package.json')).href })
  await ctx.plugin(PluginPackages)
  ctx.provide('profileContext', {
    name: 'history-q-fixture',
    dir: profileDir,
    patchPath: join(profileDir, 'cordis.patch.yml'),
    installAnchor: join(anchorDir, 'package.json'),
    cwd: workRoot,
    home: workRoot,
    startedBundles: [],
    overlayPaths: [],
    telemetryDisabledEnv: undefined,
  } as never)
  const entryId = await ctx.loader.create({
    name: entryName,
    config: { root: options.configRoot ?? options.root },
  })
  const entry = [...ctx.loader.entries()].find(candidate => candidate.id === entryId)
  assert.ok(entry?.fiber !== undefined, 'the provider entry must own an activation fiber')
  await entry.fiber.await()
  const persistence = ctx.reflect.get('sessionPersistence') as object | undefined
  assert.ok(persistence !== undefined, 'the provider must register sessionPersistence')
  return {
    ctx,
    persistence,
    entry: entry as unknown as AuthorityFixture['entry'],
    anchorManifestPath,
    dispose,
  }
}

async function capture(fixture: AuthorityFixture): Promise<HistoryRevisionAuthority | undefined> {
  return captureHistoryRevisionAuthority(
    fixture.ctx,
    fixture.persistence,
    new AbortController().signal,
  )
}

test('a mismatched app version, a relative root and a non-official provider are not qualified', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })

  const mismatchedVersion = await mountAuthorityFixture(life, {
    root: life.tempDir('dsh-history-q-pin-root-'),
    anchorVersion: '0.2.2-rc.2',
    provider: 'real',
  })
  try {
    assert.equal(await capture(mismatchedVersion), undefined)
  } finally {
    await mismatchedVersion.dispose()
  }

  const relativeRoot = await mountAuthorityFixture(life, {
    root: life.tempDir('dsh-history-q-relative-root-'),
    provider: 'real',
    configRoot: 'relative-persistence-root',
  })
  try {
    assert.equal(await capture(relativeRoot), undefined)
  } finally {
    await relativeRoot.dispose()
  }

  const wrongOwner = await mountAuthorityFixture(life, {
    root: life.tempDir('dsh-history-q-owner-root-'),
    provider: 'wrong-owner',
  })
  try {
    assert.equal(await capture(wrongOwner), undefined)
  } finally {
    await wrongOwner.dispose()
  }
})

test('static install facts are cached per anchor while a malformed manifest surfaces SyntaxError', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const cachedFixture = await mountAuthorityFixture(life, {
    root: life.tempDir('dsh-history-q-cache-root-'),
    provider: 'real',
  })
  try {
    const first = await capture(cachedFixture)
    assert.ok(first, 'the official fixture qualifies before its manifest changes')
    // Static installation facts are process/anchor-cached, so the same anchor
    // keeps the already-verified release identity across passes.
    writeFileSync(cachedFixture.anchorManifestPath, JSON.stringify({
      name: '@deepseek-ai/dsh',
      version: '9.9.9-cache-witness',
    }), { mode: 0o600 })
    const second = await capture(cachedFixture)
    assert.ok(second)
    assert.equal(second.scopeKey, first.scopeKey)
  } finally {
    await cachedFixture.dispose()
  }

  const malformedFixture = await mountAuthorityFixture(life, {
    root: life.tempDir('dsh-history-q-malformed-root-'),
    provider: 'real',
  })
  try {
    writeFileSync(malformedFixture.anchorManifestPath, '{ not valid json', { mode: 0o600 })
    await assert.rejects(capture(malformedFixture), SyntaxError)
  } finally {
    await malformedFixture.dispose()
  }
})

test('an unreadable static manifest surfaces EACCES instead of an ineligible verdict', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('requires POSIX non-root permission enforcement')
    return
  }
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = await mountAuthorityFixture(life, {
    root: life.tempDir('dsh-history-q-eacces-root-'),
    provider: 'real',
  })
  try {
    chmodSync(fixture.anchorManifestPath, 0o000)
    await assert.rejects(
      capture(fixture),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'EACCES',
    )
  } finally {
    chmodSync(fixture.anchorManifestPath, 0o600)
    await fixture.dispose()
  }
})

test('a fresh search service reuses the official durable proof, but a live provider restart requires replay', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const persistenceRoot = life.tempDir('dsh-history-q-h-root-')
  const fixture = await mountAuthorityFixture(life, { root: persistenceRoot, provider: 'real' })
  try {
    let captured = await capture(fixture)
    assert.ok(captured, 'the installed official provider qualifies')
    assert.equal(captured.root, persistenceRoot)
    assert.equal(captured.codec, 'zstd')
    assert.equal(captured.identity, (fixture.persistence as { identity: symbol }).identity)
    assert.equal(captured.isCurrent(), true)
    const persistence = fixture.persistence as HistorySearchPersistenceLike
    // The official JSONL writer extends the narrowed H read surface with the
    // production create handle; this qualification test owns a real source.
    const created = await (persistence as unknown as {
      create(header: object): Promise<{
        append(events: object[]): Promise<void>
        flush(): Promise<void>
        close(): Promise<void>
      }>
    }).create({
      version: SESSION_FORMAT_VERSION,
      id: SessionId('q-h-restart-session'),
      createdAt: Date.now(),
      cwd: persistenceRoot,
      isSeeded: false,
    })
    try {
      await created.append([{
        type: 'user/message',
        seq: 0,
        time: Date.now(),
        surfaceOp: 'append',
        data: {
          id: 'q-h-restart-message',
          role: 'user',
          content: [{ type: 'text', text: 'real provider restart accepted input' }],
          source: { kind: 'user', rpcId: 'q-h-restart-rpc' },
        },
      }])
      await created.flush()
    } finally {
      await created.close()
    }

    const sessions: HistorySearchSessionsLike = {
      list: () => [],
      get: () => undefined,
    }
    const query: HistorySearchQueryLike = {
      async observeSession() { throw new Error('a cold restart path must not observe a live Session') },
    }
    const profile = fixture.ctx.reflect.get('profileContext') as { dir: string }
    const controller = new AbortController()
    const invocationCtx = fixture.ctx.extend({
      invocation: {
        peer: { principal: { kind: 'owner' }, signal: controller.signal } as never,
        signal: controller.signal,
      } as never,
    })
    const mountService = async () => {
      let service!: PiTuiHistorySearchHostService
      const fiber = invocationCtx.plugin(pluginCtx => {
        service = new PiTuiHistorySearchHostService(pluginCtx, {
          profileContext: () => ({ dir: profile.dir }) as never,
          sessionPersistence: () => fixture.ctx.reflect.get('sessionPersistence') as HistorySearchPersistenceLike | undefined,
          sessions: () => sessions,
          workspaceRegistry: () => ({ archivedSessionIds: [] }),
          sessionQuery: () => query,
          revisionAuthority: (current, signal) => captureHistoryRevisionAuthority(fixture.ctx, current, signal),
        })
      })
      await fiber
      return { service, dispose: () => fiber.dispose() }
    }
    let owner = await mountService()
    let service = owner.service
    try {
      const waitReady = async (label: string): Promise<void> => {
        await vi.waitFor(async () => {
          const answer = await service.search({ scope: 'all', query: 'real provider restart', limit: 10 }, controller.signal)
          assert.equal(answer.kind, 'ready', label + ': ' + JSON.stringify(answer))
        }, { timeout: 15_000, interval: 20 })
      }
      await waitReady('real Q+H first pass')
      const first = await service.search({ scope: 'all', query: 'real provider restart', limit: 10 }, controller.signal)
      assert.equal(first.kind, 'ready')
      assert.ok(first.kind === 'ready' && first.items.length === 1)
      assert.equal(first.items[0]?.messageId, 'q-h-restart-message')
      // A real completed cold replay must mint a proof before the replacement
      // can demonstrate that an otherwise usable proof is refused.
      const projection = (service as unknown as { index: import('../../src/app/host/features/history-search-index.ts').HistorySearchIndex }).index
      const proof = projection.sourceProofOf('q-h-restart-session')
      assert.ok(proof, 'the first real cold replay committed a durable proof')
      assert.equal(proof.scopeKey, captured.scopeKey)

      // Close the search owner and its index, then replace the actual Loader
      // provider. A fresh search owner can reuse the durable proof from the
      // unchanged official source, without opening its event log.
      const activation = Object.getPrototypeOf(fixture.entry.fiber) as { restart(): Promise<void> }
      await owner.dispose()
      await activation.restart()
      assert.equal(captured.isCurrent(), false)
      const restartedPersistence = fixture.ctx.reflect.get('sessionPersistence') as HistorySearchPersistenceLike
      const restarted = await captureHistoryRevisionAuthority(fixture.ctx, restartedPersistence, controller.signal)
      assert.ok(restarted)
      assert.equal(restarted.scopeKey, captured.scopeKey)
      assert.notEqual(restarted.identity, captured.identity)
      const restartedRaw = (restartedPersistence as unknown as { [symbols.original]?: HistorySearchPersistenceLike })[symbols.original] ?? restartedPersistence
      const restartedOpen = vi.spyOn(restartedRaw, 'open')
      owner = await mountService()
      service = owner.service
      await waitReady('fresh search owner with the persisted official proof')
      const hit = await service.search({ scope: 'all', query: 'real provider restart', limit: 10 }, controller.signal)
      assert.equal(hit.kind, 'ready')
      assert.deepEqual(hit.items, first.items)
      assert.notEqual(hit.generation, first.generation, 'a new owner has a new cursor generation')
      assert.equal(restartedOpen.mock.calls.length, 0, 'unchanged real persisted source must not be replayed on cold startup')
      restartedOpen.mockRestore()
      captured = restarted

      // A provider replacement WHILE the search owner is live is different:
      // the old epoch must fail closed and its replacement must replay.
      await activation.restart()
      assert.equal(captured.isCurrent(), false)
      const currentPersistence = fixture.ctx.reflect.get('sessionPersistence') as HistorySearchPersistenceLike
      const recaptured = await captureHistoryRevisionAuthority(fixture.ctx, currentPersistence, controller.signal)
      assert.ok(recaptured, 'the replacement official provider qualifies independently')
      assert.notEqual(recaptured.service, captured.service)
      assert.notEqual(recaptured.identity, captured.identity)
      assert.equal(recaptured.scopeKey, captured.scopeKey, 'the unchanged installation still has the same durable scope')
      assert.equal(recaptured.isCurrent(), true)
      const raw = (currentPersistence as unknown as { [symbols.original]?: HistorySearchPersistenceLike })[symbols.original] ?? currentPersistence
      const open = vi.spyOn(raw, 'open')
      const stale = await service.search({ scope: 'all', query: 'real provider restart', limit: 10 }, controller.signal)
      assert.deepEqual(stale, { kind: 'incomplete', reason: 'reconciling' }, 'the old epoch cannot remain ready after the real provider restart')
      assert.equal(open.mock.calls.length, 0, 'the Owner read must not itself replay a cold source')
      await (service as unknown as { verifySources(): Promise<void> }).verifySources()
      await waitReady('real Q+H recovered pass')
      const recovered = await service.search({ scope: 'all', query: 'real provider restart', limit: 10 }, controller.signal)
      assert.equal(recovered.kind, 'ready')
      assert.ok(recovered.kind === 'ready' && recovered.items.length === 1)
      assert.equal(recovered.items[0]?.preview, 'real provider restart accepted input')
      assert.ok(open.mock.calls.some(([id, mode]) => id === 'q-h-restart-session' && mode === 'read'),
        'the real replacement requires an official source replay despite the matching durable proof')
      open.mockRestore()
    } finally {
      vi.restoreAllMocks()
      await owner.dispose()
    }
  } finally {
    await fixture.dispose()
  }
})
