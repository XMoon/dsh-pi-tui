/**
 * TSP-7 PR-D: the TSP renderer module graph carries NO command executor.
 *
 * The whole-footer command surface and the custom command items are
 * EXPLICIT_UNAVAILABLE in TSP; the structural guarantee behind that claim is
 * that the TSP renderer modules never import the PiTui footer executors (the
 * command runner, the dynamic item runtime or the ANSI composer). This is
 * the static half of the zero-execution witness; the runtime half (no
 * command output, no command string, no trust read on a hostile project
 * config) lives in test/app/tern-tsp-footer-config-direct.vitest.ts.
 * @module @xmoon76/dsh-pi-tui/tsp-no-command-executor.test
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { test } from 'vitest'

import { parseImportSpecifiers, parseValueDynamicImports, resolveRelativeImport, staticImportCandidates } from '../../scripts/application-architecture-gate.mjs'
import { productionFilesUnder } from '../support/owner-modules.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The PiTui footer executor modules a TSP module must never import. */
const FORBIDDEN_MODULES = [
  'command-runner',
  'dynamic-item-runtime',
  'runtime',
  'composer',
]

const forbidden = new Set(FORBIDDEN_MODULES.map(name => `src/tui/footer/${name}.ts`))
function forbiddenImport(source, file) {
  const specifiers = [
    ...parseImportSpecifiers(source, file).map(edge => edge.specifier),
    ...parseValueDynamicImports(source, file).map(edge => edge.specifier),
    ...Array.from(source.matchAll(/require\s*\(\s*["']([^"']+)["']\s*\)/g), match => match[1]),
  ]
  return specifiers.find(specifier => {
    const target = resolveRelativeImport(file, specifier)
    return target !== undefined && staticImportCandidates(target).some(candidate => forbidden.has(candidate))
  })
}

test('no TSP renderer module imports the PiTui footer executors', () => {
  const files = productionFilesUnder(ROOT, 'src/tui/tsp')
  assert.ok(files.length > 0)
  for (const file of files) {
    assert.equal(forbiddenImport(readFileSync(join(ROOT, file), 'utf8'), file), undefined, file)
  }
})

test('the detector sees actual static, dynamic, re-export, require and nested edges', () => {
  const cases = [
    ["import '../footer/command-runner.js'", '../footer/command-runner.js'],
    ["import type { X } from '../footer/dynamic-item-runtime.ts'", '../footer/dynamic-item-runtime.ts'],
    ["void import('../footer/runtime.ts')", '../footer/runtime.ts'],
    ["const m = require('../footer/composer.ts')", '../footer/composer.ts'],
    ["export { x } from '../footer/runtime.ts'", '../footer/runtime.ts'],
  ]
  for (const [source, expected] of cases) {
    assert.equal(forbiddenImport(source, 'src/tui/tsp/view.ts'), expected)
  }
  assert.equal(forbiddenImport("import '../../footer/runtime.ts'", 'src/tui/tsp/nested/view.ts'), '../../footer/runtime.ts')
  assert.equal(forbiddenImport("import '../footer/builtin-items.ts'", 'src/tui/tsp/view.ts'), undefined)
})
