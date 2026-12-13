/** The shared bootstrap can resolve Host tools only on Direct.
 * The per-file Host-coupling gate cannot distinguish two branches of that
 * same module; mounted presentation tests own the observable rendering.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'

const code = (relative: string): string =>
  readFileSync(new URL(`../../src/${relative}`, import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

test('the Remote presentation bridge is Client-derived (no Host registry, no presenter callbacks)', () => {
  const clientPresenter = code('tui/transcript/client-tool-presenter.ts')
  assert.equal(clientPresenter.includes('ctx.tools'), false)
  assert.equal(clientPresenter.includes('ctx.get'), false)
  assert.equal(clientPresenter.includes('presentCall'), false)
  assert.equal(clientPresenter.includes('presentResult'), false)
  assert.equal(clientPresenter.includes('toolPresenterFrom'), false,
    'the Client presenter never wraps a Host registry lookup')

  const bootstrap = code('app/bootstrap.ts')
  const selection = bootstrap.slice(
    bootstrap.indexOf('const present = remoteSources === undefined'),
    bootstrap.indexOf('const signal = lifecycleController.signal'),
  )
  assert.ok(selection.includes('toolPresenterFrom('),
    'the Direct branch keeps the Host presenter compatibility')
  assert.ok(selection.includes('createClientToolPresenter()'),
    'the Remote branch mounts the Client-derived presenter')
  // Review F7: the Host tools registry LOOKUP must sit inside the Direct
  // branch's lazy resolver — the Remote bootstrap path never resolves it.
  const directBranch = selection.slice(
    selection.indexOf('toolPresenterFrom('),
    selection.indexOf('createClientToolPresenter()'),
  )
  assert.ok(directBranch.includes("ctx.get('tools')"),
    'the Host tools lookup lives inside the Direct-only resolver')
  assert.equal(selection.slice(selection.indexOf('createClientToolPresenter()')).includes('ctx.get'), false,
    'the Remote presenter path performs no ctx.get lookup')
})
