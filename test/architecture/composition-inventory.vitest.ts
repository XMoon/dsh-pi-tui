import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compositionFilesUnder, compositionSource, compositionSourceUnder } from '../support/composition-surface.ts'
import { aliasAwareConstructionSites, parseSources, productionSources, productionSourcesUnder } from '../support/owner-modules.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const SINGLE_OWNER_SITES: ReadonlyArray<readonly [string, number, string]> = [
  // Composition-root authority/binding constructions (the root IS the owner;
  // plan A5b §7.6.4 lists these as legitimate bootstrap composition).
  ['createSessionOwnershipCore({', 1, 'src/app/bootstrap.ts'],
  ['createSessionScopeAuthority({', 1, 'src/app/bootstrap.ts'],
  ['createDirectApplicationRuntime({', 1, 'src/app/bootstrap.ts'],
  ['bindSessionRuntime(', 1, 'src/app/bootstrap.ts'],
  ['bindSubmissionRuntime({', 1, 'src/app/bootstrap.ts'],
  ['createSurfaceRuntime<SessionEvent>({', 1, 'src/app/bootstrap.ts'],
  ['bindCommandRuntime({', 1, 'src/app/command/surface.ts'],
  ['createProcessTui(', 1, 'src/app/surface/runtime.ts'],
  ['createOpeningJournal(', 1, 'src/app/surface/runtime.ts'],
  ['new TaskBrowserRuntime(', 1, 'src/app/surface/task-runtime.ts'],
  ['new PluginManagerController(', 1, 'src/app/surface/plugin-manager-runtime.ts'],
  // A5b-1: two distinct transcript windows — the main session and the viewed
  // child — each owned by its presentation module.
  ['new TranscriptWindowController(', 1, 'src/app/surface/session-presentation.ts'],
  ['new TranscriptWindowController(', 1, 'src/app/surface/viewer-runtime.ts'],
]


test('ownership and surface construction sites remain singular across production', { timeout: 30_000 }, () => {
  const expected = new Map<string, string[]>()
  for (const [site, count, owner] of SINGLE_OWNER_SITES) {
    const name = site.replace(/^new /u, '').replace(/[(<{].*$/u, '')
    expected.set(name, [...(expected.get(name) ?? []), ...Array<string>(count).fill(owner)])
  }
  for (const name of ['createViewerRuntime', 'createSubmissionController', 'createApplicationEvents']) expected.set(name, ['src/app/bootstrap.ts'])
  const snapshot = parseSources(productionSources())
  for (const [name, owners] of expected) {
    assert.deepEqual(aliasAwareConstructionSites(name, snapshot), owners.sort(), name)
  }
  // Standalone TuiApp legitimately constructs a default store when none is injected.
  const statusSites = aliasAwareConstructionSites('StatusStore', snapshot)
  assert.ok(statusSites.includes('src/app/surface/runtime.ts'))
  assert.ok(!statusSites.some(file => file === 'src/index.ts' || file === 'src/app/bootstrap.ts' || file.startsWith('src/app/bootstrap/')))
})

test('the mounted TuiApp has exactly one lifetime owner', () => {
  const indexSource = compositionSource()
  // The runner borrows the mounted reference; only the surface owner releases it.
  assert.match(indexSource, /app = surface\.app/u, 'the runner borrows the mounted app from the surface owner')
  assert.doesNotMatch(indexSource, /app\?\.dispose\(\)/u, 'the runner must not dispose the mounted app')
  assert.doesNotMatch(indexSource, /app\.dispose\(\)/u, 'the runner must not dispose the mounted app')
})

test('the turn flush is initialized before the routing source is attached', () => {
  const source = compositionSource()
  const declaration = source.indexOf('const flushTurn = (): void => {')
  const attach = source.indexOf('surface.attachEventRouting({')
  const binding = source.indexOf('flushTurn: () => flushTurn(),')
  assert.ok(declaration >= 0, 'the composition must declare the turn flush')
  assert.ok(attach >= 0, 'the composition must attach the routing source')
  assert.ok(binding >= 0, 'the routing source must bind the turn flush')
  assert.ok(declaration < attach,
    'the turn flush must be initialized before the routing source is attached')
  assert.ok(attach < binding,
    'the routing attach must be the place that binds the turn flush')
})

test('durable event wiring precedes Direct stream acquisition and release registration', () => {
  const source = compositionSource()
  const steps = [
    'installSessionEventWiring({ ctx, direct: remoteSources === undefined, surface })',
    'const assistantStreamHandle = directAssistantRuntime.installAssistantStream({',
    "lifecycleController.signal.addEventListener('abort', assistantStreamHandle, { once: true })",
    'installRuntimeEventWiring({ ctx, direct: remoteSources === undefined, surface })',
  ]
  let previous = -1
  for (const step of steps) {
    const at = source.indexOf(step)
    assert.ok(at > previous, step)
    previous = at
  }
})

test('a .tsx production duplicate cannot escape the single-owner scans', (t) => {
  // TS1 closed the `.tsx` hole in the production architecture gate; this helper
  // (the whole-tree duplicate DETECTOR behind the A5b single-owner locks) must
  // scan the SAME extension set, and must parse a `.tsx` module as TSX. Without
  // both, a JSX-bearing production module could hold a second composition
  // construction invisibly.
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-a5b-tsx-')
  mkdirSync(join(root, 'src', 'app', 'surface'), { recursive: true })
  writeFileSync(join(root, 'src', 'app', 'bootstrap.ts'), 'export const bootstrap = 1\n')
  const jsxSource = [
    'export function Probe() {',
    '  return (',
    '    <section data-probe={createSessionOwnershipCore({})}>',
    '      probe',
    '    </section>',
    '  )',
    '}',
    '',
  ].join('\n')
  const rel = 'src/app/surface/duplicate.tsx'
  writeFileSync(join(root, rel), jsxSource)

  const sources = productionSourcesUnder(root)
  assert.deepEqual(
    sources.map(({ rel: scanned }) => scanned),
    ['src/app/bootstrap.ts', rel],
    'the production scan must include the .tsx module',
  )
  assert.deepEqual(
    aliasAwareConstructionSites('createSessionOwnershipCore', parseSources(sources)),
    [rel],
    'a duplicate composition construction in a .tsx production module must be attributed to its own file',
  )
  // Positive control for the parser kind: under the WRONG kind the JSX file is
  // not a valid module, so the scan of the same bytes cannot be the reason this
  // passes. The same construction in a real `.ts` file is still found.
  const tsSpelling = [{ rel: 'src/app/surface/duplicate.ts', source: 'export const s = createSessionOwnershipCore({})\n' }]
  assert.deepEqual(aliasAwareConstructionSites('createSessionOwnershipCore', parseSources(tsSpelling)), ['src/app/surface/duplicate.ts'])
  assert.deepEqual(
    aliasAwareConstructionSites('createSessionOwnershipCore', parseSources([{ rel: 'src/app/surface/duplicate.ts', source: jsxSource }])),
    [],
    'the JSX source parsed as plain TS must not silently look like a scanned module — the extension drives the parser kind',
  )
})

test('the composition zone is enumerated RECURSIVELY (nested helpers included)', (t) => {
  // The zone is the WHOLE `src/app/bootstrap/**` subtree (§7/§18/§20): a
  // one-level `readdir` lets a nested helper escape the composition/owner-surface
  // locks while the architecture gate (which treats the directory as the zone)
  // still accepts it. Proven through the REAL enumerators the locks use, and
  // through the real composition surface on a fixture tree.
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-zone-nested-')
  mkdirSync(join(root, 'src', 'app', 'bootstrap', 'nested'), { recursive: true })
  writeFileSync(join(root, 'src', 'index.ts'), 'export const entry = 1\n')
  writeFileSync(join(root, 'src', 'app', 'bootstrap.ts'), 'export const bootstrap = 1\n')
  writeFileSync(join(root, 'src', 'app', 'bootstrap', 'top.ts'), 'export const top = 1\n')
  writeFileSync(join(root, 'src', 'app', 'bootstrap', 'nested', 'probe.tsx'), 'export const probe = <span />\n')
  writeFileSync(join(root, 'src', 'app', 'bootstrap', 'nested', 'alt.mts'), 'export const alt = 1\n')
  writeFileSync(join(root, 'src', 'app', 'bootstrap', 'nested', 'ignored.md'), 'not source\n')
  assert.deepEqual(
    compositionFilesUnder(root),
    [
      'src/index.ts',
      'src/app/bootstrap.ts',
      'src/app/bootstrap/nested/alt.mts',
      'src/app/bootstrap/nested/probe.tsx',
      'src/app/bootstrap/top.ts',
    ],
    'the composition surface must include a NESTED zone helper over every production extension',
  )
  // ...and their CONTENT is part of the composed surface text, not just the
  // file list. This proves enumeration, not semantic detection of a broad bag.
  writeFileSync(
    join(root, 'src', 'app', 'bootstrap', 'nested', 'bad.ts'),
    'interface NestedProbe { readonly value: unknown }\n',
  )
  const composed = compositionSourceUnder(root)
  assert.ok(composed.includes('interface NestedProbe {'),
    'a declaration in a NESTED composition helper must appear in the composed composition surface')
  assert.ok(composed.includes('// >>> src/app/bootstrap/nested/bad.ts'),
    'the composed surface must banner the nested helper it now covers')

})

test('a shared parsed snapshot does not share the alias interpretation between symbols', () => {
  // The snapshot shares declaration and call-site facts, not the alias
  // interpretation. Follow a reverse-ordered alias chain from an import,
  // retain both construction sites, and keep the other symbol independent.
  const sources = [
    { rel: 'src/alpha.ts', source: [
      'const Forward = AlphaAlias',
      'const AlphaAlias = (ImportedAlpha as typeof ImportedAlpha)',
      "import { alpha as ImportedAlpha } from './origin.ts'",
      'export function useAlpha() { (Forward)(); new AlphaAlias() }',
    ].join('\n') },
    { rel: 'src/beta.ts', source: 'export const beta = 1\nconst BetaAlias = beta\nexport function useBeta() { BetaAlias() }\n' },
  ]
  const snapshot = parseSources(sources)
  assert.deepEqual(aliasAwareConstructionSites('alpha', snapshot), ['src/alpha.ts', 'src/alpha.ts'],
    'alpha must resolve its transitive aliases and count both sites, not another symbol\'s')
  assert.deepEqual(aliasAwareConstructionSites('beta', snapshot), ['src/beta.ts'],
    'beta must resolve only its own alias, not another symbol\'s')
  // The order of the queries must not matter: a shared snapshot resolves each
  // symbol independently, so querying in either order gives the same answers.
  const reversed = parseSources(sources)
  assert.deepEqual(aliasAwareConstructionSites('beta', reversed), ['src/beta.ts'])
  assert.deepEqual(aliasAwareConstructionSites('alpha', reversed), ['src/alpha.ts', 'src/alpha.ts'])
  // A shared snapshot must give the SAME answer as a fresh per-symbol
  // snapshot — sharing the parse may not change any result.
  for (const name of ['alpha', 'beta']) {
    assert.deepEqual(
      aliasAwareConstructionSites(name, snapshot),
      aliasAwareConstructionSites(name, parseSources(sources)),
      `${name} must resolve identically against a shared and against a fresh snapshot`,
    )
  }
  // A DIFFERENT snapshot is independent of the first (no shared state).
  assert.deepEqual(aliasAwareConstructionSites('alpha', parseSources([{ rel: 'src/other.ts', source: 'export const alpha = 1\n' }])), [],
    'a different snapshot must not inherit the first snapshot\'s findings')
  // A symbol that exists nowhere yields zero sites (the negative control).
  assert.deepEqual(aliasAwareConstructionSites('ThisNameDoesNotExistAnywhere', snapshot), [],
    'a name that exists nowhere must have zero construction sites')
})
