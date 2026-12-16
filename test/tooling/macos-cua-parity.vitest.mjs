/**
 * Opt-in guard for the macOS CUA Split qualification project.
 *
 * The real native matrix lives in the macOS-only `split-process-cua` project
 * and is selected by `pnpm test:split:process:cua` with the operator's model
 * route patch/credentials. This tooling test is the L0 policy guard only: it
 * proves that the project stays explicitly opt-in outside ordinary tests, pack
 * and CI, and that its script selects only its own project. It does NOT prove
 * native CUA, the Question seat, the Attachment sink or macOS TCC.
 *
 * @module macos-cua-parity.vitest
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'vitest'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

test('the macOS CUA Split project stays an explicit opt-in outside ordinary tests, pack and CI', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts?.['test:split:process:cua'],
    'vitest run --config vitest.split.config.ts --project split-process-cua')
  for (const scriptName of [
    'test', 'test:product', 'test:tooling', 'pack:release', 'verify:release',
    'smoke:release', 'test:split:process', 'test:split:process:optional',
    'test:split:process:browser', 'test:split:upgrade',
  ]) {
    const body = pkg.scripts?.[scriptName]
    assert.equal(typeof body, 'string', `the ${scriptName} script is missing`)
    assert.doesNotMatch(body, /split-process-cua|test:split:process:cua/u,
      `${scriptName} must not run the macOS CUA qualification`)
  }
  const config = readFileSync(join(ROOT, 'vitest.split.config.ts'), 'utf8')
  assert.match(config, /name:\s*'split-process-cua'/u)
  assert.match(config, /test\/integration\/split-process\/cua\/\*\*\/\*\.vitest\.ts/u)
  const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.doesNotMatch(ci, /split-process-cua|test:split:process:cua|macos-cua-parity/u,
    'CI must not select the operator-assisted macOS CUA qualification')
})
