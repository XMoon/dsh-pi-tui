import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
// @ts-expect-error -- the architecture gate is an untyped .mjs script.
import { parseImportSpecifiers, parseValueDynamicImports, resolveRelativeImport, staticImportCandidates } from '../../../scripts/application-architecture-gate.mjs'
import { loadOfficialClientModulesOnce, mountRemoteClientDomainPrerequisites } from '../../../src/app/remote/client-runtime.ts'
import {
  loadInstalledCompanionJobModules,
  loadInstalledCompanionTerminalRemote,
} from '../../../src/app/remote/companion-client-runtime.ts'
import { captureScopedClientBundleOnce } from '../../../src/app/remote/client-module-loader.ts'
import { testLifecycle } from '../../support/temp-lifecycle.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const anchor = realpathSync(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-session-controller/package.json'))

function valueClosure(entry: string, options: { readonly dynamic?: boolean } = {}): { files: Set<string>; bare: Set<string> } {
  const includeDynamic = options.dynamic !== false
  const files = new Set<string>()
  const bare = new Set<string>()
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.pop()!
    const rel = relative(ROOT, file).split('\\').join('/')
    if (files.has(rel)) continue
    files.add(rel)
    const source = readFileSync(file, 'utf8')
    const edges = [
      ...(parseImportSpecifiers(source, rel) as Array<{ specifier: string; moduleTypeOnly?: boolean }>)
        .filter(edge => !edge.moduleTypeOnly),
      ...(includeDynamic ? parseValueDynamicImports(source, rel) : []),
    ]
    for (const { specifier } of edges) {
      const target = resolveRelativeImport(rel, specifier)
      if (target === undefined) {
        bare.add(specifier)
        continue
      }
      const resolved = [...staticImportCandidates(target), target]
        .map(candidate => join(ROOT, candidate))
        .find(candidate => existsSync(candidate) && statSync(candidate).isFile())
      if (resolved === undefined) throw new Error(`unresolved relative import ${specifier} from ${rel}`)
      queue.push(resolved)
    }
  }
  return { files, bare }
}

function fakeContext(): {
  readonly context: Parameters<typeof mountRemoteClientDomainPrerequisites>[0]['context']
  readonly mounted: unknown[]
} {
  const mounted: unknown[] = []
  const services = new Map<string, unknown>()
  const generation = { getSnapshot: () => undefined, subscribe: () => () => {} }
  const connection = { generation }
  services.set('typert', {})
  services.set('connection', connection)
  services.set('remote', {
    $mount: async (contribution: unknown) => {
      mounted.push(contribution)
      return async () => {}
    },
  })
  const fiber = () => Object.assign(Promise.resolve(), { dispose: async () => {} })
  const context = {
    get: (name: string) => {
      if (name === 'sessions') return { list: { getSnapshot: () => ({ phase: 'ready' }) } }
      return services.get(name)
    },
    plugin: () => fiber(),
  } as unknown as Parameters<typeof mountRemoteClientDomainPrerequisites>[0]['context']
  return { context, mounted }
}

test('full and companion module loading share the resolved-file capture cache across anchors', async () => {
  const first = await loadInstalledCompanionJobModules(anchor)
  assert.equal(typeof first.client.apply, 'function')
  assert.ok(Array.isArray(first.client.inject))
  assert.ok(Array.isArray(first.remote.descriptors))
  assert.ok(first.remote.descriptors.length > 0)

  // A second companion load must reuse the exact same module-export table.
  const second = await loadInstalledCompanionJobModules(anchor)
  assert.ok(Object.is(first, second))

  // The full Client domain capture for the SAME anchor must also tolerate the
  // browser-form Jobs bundle already having been evaluated by the companion
  // load (shared cache: never capture the empty ESM namespace `{}`).
  const { context, mounted } = fakeContext()
  const prerequisites = await mountRemoteClientDomainPrerequisites({ context, dshAnchor: anchor })
  assert.ok(mounted.length >= 21, 'the full Client capture mounted the official contributions')
  await prerequisites.dispose()

  const afterFull = await loadInstalledCompanionJobModules(anchor)
  assert.ok(Object.is(first, afterFull))
  assert.equal(typeof afterFull.client.apply, 'function')

  // The full runtime's source anchor is a different path from the installed
  // package.json anchor, but both resolve the SAME physical browser bundle.
  const sourceFull = await loadOfficialClientModulesOnce()
  assert.equal(typeof sourceFull.jobs?.apply, 'function')
})

test('the companion terminal remote loads from the same installed anchor single-flight', async () => {
  const first = await loadInstalledCompanionTerminalRemote(anchor)
  const second = await loadInstalledCompanionTerminalRemote(anchor)
  assert.ok(Object.is(first, second))
  assert.ok(Array.isArray(first.descriptors))
  assert.ok(first.descriptors.length > 0)
})

test('companion-client-runtime has no static client-runtime or 21-remote closure', () => {
  const closure = valueClosure(join(ROOT, 'src/app/remote/companion-client-runtime.ts'), { dynamic: false })
  assert.equal(closure.files.has('src/app/remote/client-runtime.ts'), false,
    'companion-client-runtime must never import client-runtime.ts')
  assert.equal([...closure.files].some(file => file.startsWith('src/app/remote/client-ui-runtime')), false)
  const remotes = [...closure.bare].filter(specifier => specifier.startsWith('@deepseek-ai/') && specifier.endsWith('/remote'))
  assert.deepEqual(remotes, [], 'no generated /remote contribution may be statically imported')
  assert.equal(closure.bare.has('@deepseek-ai/dsh-client-store'), true,
    'the shared platform static Store is the only bundled Client module')
})

test('the standalone companion hosts never reach app/remote or the bundled client store', () => {
  for (const hostFile of [
    'src/app/bootstrap/companion-terminal-host.ts',
    'src/app/bootstrap/companion-job-host.ts',
  ]) {
    const closure = valueClosure(join(ROOT, hostFile), { dynamic: false })
    assert.equal([...closure.files].some(file => file.startsWith('src/app/remote/')), false,
      `${hostFile} must not import app/remote/**`)
    assert.equal(closure.bare.has('@deepseek-ai/dsh-client-store'), false,
      `${hostFile} must not import the bundled Store`)
  }
})

test('captureScopedClientBundleOnce keys by resolved module file and serializes distinct concurrent captures', async (t) => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-companion-loader-')
  const idA = `synthetic-a-${randomUUID()}`
  const idB = `synthetic-b-${randomUUID()}`
  const fileA = join(root, 'a.mjs')
  const fileB = join(root, 'b.mjs')
  const anchorA = join(root, 'anchor-a.json')
  const anchorB = join(root, 'anchor-b.json')
  const bundle = (id: string, delayMs: number): string => [
    `await new Promise(resolve => setTimeout(resolve, ${String(delayMs)}))`,
    `globalThis.window.__ModuleLoader__.load({ id: ${JSON.stringify(id)}, factory: () => ({ id: ${JSON.stringify(id)}, apply() {}, inject: [] }) })`,
  ].join('\n')
  writeFileSync(fileA, `${bundle(idA, 0)}\n`, { mode: 0o600 })
  writeFileSync(fileB, `${bundle(idB, 0)}\n`, { mode: 0o600 })
  writeFileSync(anchorA, '{}\n', { mode: 0o600 })
  writeFileSync(anchorB, '{}\n', { mode: 0o600 })
  const resolved = new Map([
    [`${idA}/client`, fileA],
    [`${idB}/client`, fileB],
  ])
  const requireFromAnchor = {
    resolve: (specifier: string): string => {
      const target = resolved.get(specifier)
      if (target === undefined) throw new Error(`unexpected synthetic Client specifier ${specifier}`)
      return target
    },
  } as unknown as NodeJS.Require
  const initialWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

  const first = await captureScopedClientBundleOnce({
    anchor: anchorA,
    bundleId: idA,
    specifier: `${idA}/client`,
    expectedIds: [idA],
    requireFromAnchor,
  }) as { readonly id: string }
  const second = await captureScopedClientBundleOnce({
    anchor: anchorB,
    bundleId: idA,
    specifier: `${idA}/client`,
    expectedIds: [idA],
    requireFromAnchor,
  }) as { readonly id: string }
  assert.equal(first.id, idA)
  assert.ok(Object.is(first, second), 'two anchors resolving the same physical bundle share one capture')

  // Distinct delayed bundles would interleave their global shim installs and
  // imports without the serialization queue.
  const idC = `synthetic-c-${randomUUID()}`
  const idD = `synthetic-d-${randomUUID()}`
  const fileC = join(root, 'c.mjs')
  const fileD = join(root, 'd.mjs')
  writeFileSync(fileC, `${bundle(idC, 40)}\n`, { mode: 0o600 })
  writeFileSync(fileD, `${bundle(idD, 120)}\n`, { mode: 0o600 })
  resolved.set(`${idC}/client`, fileC)
  resolved.set(`${idD}/client`, fileD)
  const [third, fourth] = await Promise.all([
    captureScopedClientBundleOnce({
      anchor: anchorA,
      bundleId: idC,
      specifier: `${idC}/client`,
      expectedIds: [idC],
      requireFromAnchor,
    }) as Promise<{ readonly id: string }>,
    captureScopedClientBundleOnce({
      anchor: anchorB,
      bundleId: idD,
      specifier: `${idD}/client`,
      expectedIds: [idD],
      requireFromAnchor,
    }) as Promise<{ readonly id: string }>,
  ])
  assert.equal(third.id, idC)
  assert.equal(fourth.id, idD)
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'window'), initialWindow)
})
