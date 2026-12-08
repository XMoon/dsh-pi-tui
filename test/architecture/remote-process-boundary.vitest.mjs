/**
 * M4-A0 static process-boundary guards.
 *
 * The Host-only entry and the Client-only entry are separate OS processes in
 * the same package. Their source-level value closure must stay separated:
 * the Client entry may never reach the Host composition/aggregate, and the Host
 * entry may never reach the TUI renderer or the Client UI subtree. A future
 * edit that merely renames an entry but imports the aggregate would otherwise
 * silently rebuild M3's in-process graph inside one of the PIDs.
 *
 * @module @xmoon76/dsh-pi-tui/remote-process-boundary.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseImportSpecifiers, parseValueDynamicImports, resolveRelativeImport, staticImportCandidates } from '../../scripts/application-architecture-gate.mjs'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The value-import closure rooted at one entry file.
 *  @param options.dynamic - include literal dynamic `import('...')` edges
 *    (default true). The Client entry's ONE lazy composition edge is evaluated
 *    separately from its static closure. */
function valueClosure(
  entry,
  options = {},
) {
  const includeDynamic = options.dynamic !== false
  const files = new Set()
  const bare = new Set()
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.pop()
    const rel = relative(options.root ?? ROOT, file).split('\\').join('/')
    if (files.has(rel)) continue
    files.add(rel)
    const source = readFileSync(file, 'utf8')
    const edges = [
      ...parseImportSpecifiers(source, rel).filter(edge => !edge.moduleTypeOnly),
      ...(includeDynamic ? parseValueDynamicImports(source, rel) : []),
    ]
    for (const { specifier } of edges) {
      const target = resolveRelativeImport(rel, specifier)
      if (target === undefined) {
        bare.add(specifier)
        continue
      }
      const resolved = [...staticImportCandidates(target), target]
        .map(candidate => join(options.root ?? ROOT, candidate))
        .find(candidate => existsSync(candidate) && statSync(candidate).isFile())
      if (resolved === undefined) throw new Error(`unresolved relative import ${specifier} from ${rel}`)
      queue.push(resolved)
    }
  }
  return { files, bare }
}

function assertNoMatch(files, patterns, label) {
  for (const file of files) {
    for (const pattern of patterns) {
      assert.doesNotMatch(file, pattern, `${label} value closure must not include ${file}`)
    }
  }
}

test('closure follows emitted value edges, not erased imports, and distinguishes lazy edges', t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('process-closure-')
  const entry = join(root, 'entry.ts')
  writeFileSync(entry, "import type { X } from './erased.ts'; import { type Y } from './loaded.js'; void import('./lazy.ts')")
  writeFileSync(join(root, 'loaded.ts'), 'export type Y = string')
  writeFileSync(join(root, 'lazy.ts'), 'export const x = 1')
  assert.deepEqual([...valueClosure(entry, { root, dynamic: false }).files].sort(), ['entry.ts', 'loaded.ts'])
  assert.deepEqual([...valueClosure(entry, { root }).files].sort(), ['entry.ts', 'lazy.ts', 'loaded.ts'])
  writeFileSync(entry, "import './missing.ts'")
  assert.throws(() => valueClosure(entry, { root }), /unresolved relative import/)
})

// Both transitive source closures are CPU-bound static scans, not a business latency contract.
test('the Client-only entry statically stays out of Host composition and reaches the TUI only through the one lazy runner edge', { timeout: 30_000 }, () => {
  // B2-S: the split Client DOES compose the shared Remote Domain mount
  // (`app/remote/client-runtime.ts`) and the split application runtime
  // (`app/remote/application-runtime.ts`, which reuses `createRemoteBackendRuntime`
  // from `app/remote/runtime.ts`). What it must never do is construct the M3
  // Host/Client aggregate or statically pull the TUI renderer into the Client
  // PID: the ONE real surface is reached through the literal lazy
  // `local-client-entry.ts -> app/bootstrap.ts` edge after PluginPackages.
  const entry = join(ROOT, 'src/app/remote-process/local-client-entry.ts')
  const staticClosure = valueClosure(entry, { dynamic: false })
  assertNoMatch(staticClosure.files, [
    /^src\/tui-app\.ts$/u,
    /^src\/app\/bootstrap\.ts$/u,
    /^src\/index\.ts$/u,
    /^src\/app\/remote-process\/local-host-entry\.ts$/u,
    /^src\/app\/remote-process\/host-bootstrap\.ts$/u,
  ], 'the Client-only entry static closure')
  assert.ok(staticClosure.files.has('src/app/remote-process/local-scope.ts'))
  assert.ok(staticClosure.files.has('src/app/remote-process/local-discovery.ts'))
  assert.ok(staticClosure.files.has('src/app/remote-process/local-client-surface.ts'))

  // The full value closure includes the lazily imported Client bootstrap, the
  // shared Domain/application graph and the ONE lazy runner edge (which pulls
  // the TUI into THIS process only after the composition starts). Each lazy
  // import is a literal, single-expression edge; the architecture gate owns the
  // exact bootstrap-edge exception.
  const fullClosure = valueClosure(entry)
  assert.ok(fullClosure.files.has('src/app/remote-process/client-bootstrap.ts'))
  assert.ok(fullClosure.files.has('src/app/remote-process/local-transport.ts'))
  assert.ok(fullClosure.files.has('src/app/remote/client-ui-runtime.ts'))
  assert.ok(fullClosure.files.has('src/app/remote/client-runtime.ts'),
    'the Client must mount the shared official Domain graph')
  assert.ok(fullClosure.files.has('src/app/remote/application-runtime.ts'),
    'the Client must compose the split application runtime')
  assert.ok(fullClosure.files.has('src/extensions.ts'), 'the Client entry must mount the real extension host')
  assert.ok(fullClosure.files.has('src/builtins.ts'), 'the Client entry must mount the real first-party builtins')
  assert.ok(fullClosure.bare.has('ws'), 'the Client transport must declare its own WebSocket runtime dependency')
  assert.ok(!fullClosure.files.has('src/app/remote-process/local-host-entry.ts'))
  assert.ok(!fullClosure.files.has('src/app/remote-process/host-bootstrap.ts'))
  assert.ok(fullClosure.files.has('src/app/bootstrap.ts'), 'the ONE lazy runner edge must be present')
  assert.ok(fullClosure.files.has('src/tui-app.ts'), 'the lazy runner edge is the only path to the real surface')
})

test('the Host-only entry value closure never reaches the TUI renderer or the Client UI subtree', () => {
  const closure = valueClosure(join(ROOT, 'src/app/remote-process/local-host-entry.ts'))
  assertNoMatch(closure.files, [
    /^src\/tui-app\.ts$/u,
    /^src\/app\/remote-process\/client-bootstrap\.ts$/u,
    /^src\/app\/remote\/client-ui-runtime\.ts$/u,
    /^src\/extensions\.ts$/u,
    /^src\/builtins\.ts$/u,
  ], 'the Host-only entry')
  assert.ok(closure.files.has('src/app/remote-process/host-bootstrap.ts'))
  assert.ok(closure.files.has('src/app/remote-process/local-scope.ts'))
  assert.ok(closure.files.has('src/app/remote-process/local-discovery.ts'))
  assert.ok(closure.files.has('src/app/remote/host-prerequisites.ts'))
  assert.ok(!closure.files.has('src/app/remote-process/local-transport.ts'))
  assert.ok(!closure.files.has('src/app/remote-process/client-bootstrap.ts'))
  assert.ok(!closure.files.has('src/app/remote/client-ui-runtime.ts'))
  assert.ok(![...closure.bare].some(specifier => specifier === '@xmoon76/pi-tui'))
  assert.ok(![...closure.bare].some(specifier => specifier === 'ws'), 'the Host-only PID must not carry the Client socket runtime')
})

test('the package exposes no public Host/Client process entry or bin', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const exported = Object.keys(manifest.exports ?? {})
  assert.ok(!exported.some(name => /local-(host|client)/u.test(name)), 'process entries stay internal artifacts')
  assert.equal(manifest.bin, undefined, 'the split-process entries add no CLI command')
})
