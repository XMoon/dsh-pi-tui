#!/usr/bin/env node
/**
 * @xmoon76/dsh-pi-tui/scripts/naming-gate — CI guard for the naming and
 * packaging decisions (AGENTS.md "Naming (hard rules)"): nothing here may
 * use the `dsh-tui` / `@deepseek-ai/dsh-tui` family, the profile stays
 * `pi-tui`, the fork stays private and bundled, and the bundle is the only
 * published package with its fork in `deps.onlyBundle`. Fails with a clear
 * list when any decision regresses.
 * @module naming-gate
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMPAT_MATRIX } from './lib/dsh-compat.mjs'

// The repository root IS the @xmoon76/dsh-pi-tui package root (root-package
// migration): scripts/ sits directly under it.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const checks = []

function check(name, ok, detail = '') {
  checks.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : ` — ${detail}`}`)
  if (!ok) failures.push(`${name}${detail === '' ? '' : `: ${detail}`}`)
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

const rootPkg = readJson(join(ROOT, 'package.json'))
const forkPkg = readJson(join(ROOT, 'packages', 'pi-tui', 'package.json'))

// 1. Repository + profile naming: never the reserved `tui` / `dsh-tui` family.
check('root package name is @xmoon76/dsh-pi-tui', rootPkg.name === '@xmoon76/dsh-pi-tui', rootPkg.name)
check('no @deepseek-ai/dsh-tui anywhere', !['@deepseek-ai/dsh-tui', 'dsh-tui'].some(name =>
  [rootPkg, forkPkg].some(pkg => pkg.name === name)))
for (const pkg of [rootPkg, forkPkg]) {
  const manifest = JSON.stringify(pkg)
  if (manifest.includes('@deepseek-ai/dsh-tui') || manifest.includes('"dsh-tui"')) {
    check(`no dsh-tui references in ${pkg.name}`, false)
  }
}
// The startup service keeps its stable id (internal Loader ids, fine as-is).
const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
check('patch rows keep tui-startup id and retire tui-app', patch.includes('id: tui-startup') && !patch.includes('id: tui-app'))
check('startup service keeps TUI_STARTUP_SERVICE',
  readFileSync(join(ROOT, 'src', 'startup.ts'), 'utf8').includes("export const TUI_STARTUP_SERVICE = 'tuiStartup'"))

// 2. Package roles: the fork is private + bundled; the root bundle is public.
check('fork package is private (@xmoon76/pi-tui)', forkPkg.private === true, `private=${String(forkPkg.private)}`)
check('root bundle package is public (@xmoon76/dsh-pi-tui)', rootPkg.private !== true, `private=${String(rootPkg.private)}`)
check('root bundle declares dsh.bundle.patch', rootPkg.dsh?.bundle?.patch !== undefined, rootPkg.dsh?.bundle?.patch)

// 3. The fork is bundled, never a runtime dependency of the published package.
const tsdown = readFileSync(join(ROOT, 'tsdown.config.ts'), 'utf8')
check('tsdown deps.onlyBundle includes @xmoon76/pi-tui',
  tsdown.includes("onlyBundle") && tsdown.includes("'@xmoon76/pi-tui'"))
const runtimeDeps = rootPkg.dependencies ?? {}
check('@xmoon76/pi-tui is NOT a runtime dependency of the bundle',
  !(runtimeDeps['@xmoon76/pi-tui'] !== undefined), runtimeDeps['@xmoon76/pi-tui'] ?? 'absent')
const forkDeps = forkPkg.dependencies ?? {}
check('the fork does not depend on the bundle', !(forkDeps['@xmoon76/dsh-pi-tui'] !== undefined))

// 4. The vendored-version single source of truth stays in the fork manifest.
check('fork repository.note records the vendored commit (single source of truth)',
  typeof forkPkg.repository?.note === 'string' && forkPkg.repository.note.length > 20,
  forkPkg.repository?.note ?? 'missing')

// 5. The single explicit pack path and its packed-artifact runner stay wired.
const packArtifact = rootPkg.scripts?.['pack:artifact'] ?? ''
check('bundle pack:artifact is a lifecycle-free pack',
  packArtifact.includes('pnpm pack') && packArtifact.includes('--config.ignore-scripts=true'))
check('bundle pack:artifact carries no build, test, typecheck or smoke stage',
  !/\b(?:build|test|typecheck|smoke)\b/u.test(packArtifact))
check('bundle has no implicit lifecycle hooks',
  rootPkg.scripts?.prepack === undefined && rootPkg.scripts?.postpack === undefined && rootPkg.scripts?.prepare === undefined)
check('bundle smoke:release runs the eight-smoke runner',
  (rootPkg.scripts?.['smoke:release'] ?? '').includes('scripts/qualify-tarball.mjs'))
check('bundle pack:release orchestrates pack:artifact and smoke:release',
  (rootPkg.scripts?.['pack:release'] ?? '').includes('pack:artifact') && (rootPkg.scripts?.['pack:release'] ?? '').includes('smoke:release'))
check('bundle verify:release is the release gate',
  typeof rootPkg.scripts?.['verify:release'] === 'string' && rootPkg.scripts['verify:release'].includes('pack:release'))

// 6. The workspace has no stray dist/ or tarballs COMMITTED (dist is
//    gitignored by design; the gate checks git tracking, not the tree).
for (const [label, path] of [['root dist', 'dist'], ['packages/pi-tui/dist', 'packages/pi-tui/dist']]) {
  const tracked = spawnSync('git', ['ls-files', path], { cwd: ROOT, encoding: 'utf8' }).stdout.trim()
  check(`${label} is not committed`, tracked === '', tracked.split('\n').filter(Boolean).slice(0, 3).join(', '))
}
const tgz = spawnSync('git', ['ls-files', '*.tgz'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim()
check('no tarballs committed', tgz === '', tgz.split('\n').filter(Boolean).slice(0, 3).join(', '))

// 7. Release workflows reference the UN-scoped tarball filename: npm/pnpm
//    strip the `@` scope from tgz names (xmoon76-dsh-pi-tui-<v>.tgz), so an
//    `@xmoon76-dsh-pi-tui-*.tgz` glob in a workflow matches nothing and the
//    gate/upload/publish step fails at runtime. Guard the exact mistake the
//    2026-08-15 pack-gate review found.
for (const workflow of ['ci.yml', 'release.yml']) {
  const path = join(ROOT, '.github', 'workflows', workflow)
  if (!existsSync(path)) continue // publishing lives inside ci.yml today
  const text = readFileSync(path, 'utf8')
  check(`workflow ${workflow} uses unscoped tarball globs`,
    !text.includes('@xmoon76-dsh-pi-tui-*.tgz') && text.includes('xmoon76-dsh-pi-tui-*.tgz'))
}

// 8. The bundle's dsh dependency contract is declared in ONE place and the
//    gate enforces it against the actual source (AGENTS.md rule 7): every
//    `@deepseek-ai/*` package imported by `src/` (value OR type) must be a
//    peerDependency, and every peerDependency must have a runtime consumer.
//    Loader declarations in cordis.patch.yml are runtime consumers too;
//    a provider need not also be imported by TypeScript.
//    A peer that only appears in a comment or a test is not a runtime
//    contract; an import with no peer breaks the in-box resolution rule and
//    can duplicate `@deepseek-ai` copies in the profile (first tool call
//    crashes). `dsh-session-query` was removed by this rule: the picker
//    types it structurally (src/tui/pickers/sessions.ts) and reads the service off the
//    live context, so it never needed the package.
const bundleSrc = join(ROOT, 'src')
const srcFiles = (() => {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(path)
    }
  }
  walk(bundleSrc)
  return out
})()
const srcImports = new Set()
const dynamicImports = new Set()
for (const file of srcFiles) {
  const text = readFileSync(file, 'utf8')
  for (const match of text.matchAll(/from\s+['"]@deepseek-ai\/([^'"\/]+)/g)) {
    srcImports.add(`@deepseek-ai/${match[1]}`)
  }
  // A value dynamic import is a runtime consumer too (but a `typeof import()`
  // type query is not). The Host bundle loads before the official profile
  // boot installs its peer-resolution interception, so an official peer used
  // only after boot stays a dynamic import instead of a static top-level
  // import in the installed profile.
  for (const match of text.matchAll(/(?<!typeof\s+)import\s*\(\s*['"]@deepseek-ai\/([^'"\/]+)/g)) {
    dynamicImports.add(`@deepseek-ai/${match[1]}`)
  }
  // Runtime service access via ctx.get('name') must stay structural: a
  // package that is ONLY read this way (never imported) has no place in
  // the peer list — same rule as dsh-session-query.
}
const patchImports = new Set(
  [...patch.matchAll(/^\s+name:\s*['"](@deepseek-ai\/[^'"\/]+)(?:\/[^'"]+)?['"]\s*$/gmu)].map(match => match[1]),
)
const peers = new Set(Object.keys(rootPkg.peerDependencies ?? {}))
const INLINE_BUILD_INPUTS = new Map([
  ['@deepseek-ai/dsh-client-store', 'Client platform Store'],
  ['@deepseek-ai/dsh-util-text-search', 'official text search'],
  ['@deepseek-ai/dsh-timeline', 'official Timeline headless closure'],
])
for (const imported of [...srcImports].sort()) {
  const inlineLabel = INLINE_BUILD_INPUTS.get(imported)
  if (inlineLabel !== undefined) {
    // Each listed package is an exact development build input bundled into
    // the published artifact, never a runtime dependency, peer or
    // user-install prerequisite. Every other @deepseek-ai import must still
    // have a Harness peer.
    const bundled = rootPkg.dependencies?.[imported] === undefined
      && rootPkg.devDependencies?.[imported] === COMPAT_MATRIX.current.upgradeDsh
      && tsdown.includes(`'${imported}'`)
      && !peers.has(imported)
    check(`${inlineLabel} is an exact bundled build input, not a peer`, bundled,
      `dependencies=${String(rootPkg.dependencies?.[imported])} dev=${String(rootPkg.devDependencies?.[imported])} peer=${String(peers.has(imported))}`)
    continue
  }
  check(`peer declared for src import ${imported}`, peers.has(imported), peers.has(imported) ? '' : 'missing from peerDependencies')
}
for (const peer of [...peers].sort()) {
  if (!peer.startsWith('@deepseek-ai/')) continue // chalk etc. are regular deps
  const used = srcImports.has(peer) || dynamicImports.has(peer) || patchImports.has(peer)
  check(`peer ${peer} has a runtime consumer`, used, used ? '' : 'no source import or Loader declaration (dead peer)')
}
// The bundled Store must never leak back into the runtime dependency graph.
check('bundled Client Store is not a runtime dependency', rootPkg.dependencies?.['@deepseek-ai/dsh-client-store'] === undefined,
  String(rootPkg.dependencies?.['@deepseek-ai/dsh-client-store']))
check('bundled official text search is not a runtime dependency', rootPkg.dependencies?.['@deepseek-ai/dsh-util-text-search'] === undefined,
  String(rootPkg.dependencies?.['@deepseek-ai/dsh-util-text-search']))
check('bundled official Timeline headless closure is not a runtime dependency',
  rootPkg.dependencies?.['@deepseek-ai/dsh-timeline'] === undefined,
  String(rootPkg.dependencies?.['@deepseek-ai/dsh-timeline']))

// 9. The M0–M11 pluginization contract survives the root-package migration:
//    the public SDK subpaths and their tsdown entries must all stay present.
const exportsMap = rootPkg.exports ?? {}
for (const subpath of ['./extensions', './extensions/advanced', './extensions/unstable', './builtins']) {
  check(`exports keep ${subpath}`, exportsMap[subpath] !== undefined)
}
for (const entry of ['src/extensions.ts', 'src/builtins.ts', 'src/extension/advanced.ts', 'src/extension/unstable.ts']) {
  check(`tsdown entry keeps ${entry}`, tsdown.includes(entry))
}

for (const line of checks) console.log(line)
if (failures.length > 0) {
  console.error(`\nnaming-gate FAILED (${failures.length}):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log('\nnaming-gate passed')
