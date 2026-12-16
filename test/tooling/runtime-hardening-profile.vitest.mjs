/** Shipped base/overlay provider ownership and deployment defaults. */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { parse } from 'yaml'

const REPO_ROOT = process.cwd()
const BASE_PATCH_PATH = new URL(import.meta.resolve('@deepseek-ai/dsh-base/cordis.patch.yml'))

/** Read actual inserted rows without collapsing duplicate identities. */
function insertedRows(pathOrUrl) {
  const document = parse(readFileSync(pathOrUrl, 'utf8'))
  const inserted = (document ?? []).flatMap(entry => entry?.insert ?? [])
  return inserted.filter(row => typeof row.id === 'string')
}

const overlayDocument = parse(readFileSync(join(REPO_ROOT, 'cordis.patch.yml'), 'utf8')) ?? []
const overlay = insertedRows(join(REPO_ROOT, 'cordis.patch.yml'))
const base = insertedRows(BASE_PATCH_PATH)
const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))

/** The official row one seam must have discovered exactly once in the layer
 * that owns it. */
const BASE_OWNED_SEAMS = [
  ['authorization', '@deepseek-ai/dsh-authorization'],
  ['remote-access', '@deepseek-ai/dsh-api-remote-access'],
  ['working-directory', '@deepseek-ai/dsh-working-directory'],
  ['web-deepseek-api', '@deepseek-ai/dsh-web-deepseek-api'],
]

test('official base owns each shared seam exactly once; overlay adds no owner', () => {
  for (const [id, name] of BASE_OWNED_SEAMS) {
    assert.deepEqual(base.filter(row => row.id === id || row.name === name).map(row => [row.id, row.name]), [[id, name]])
    assert.equal(overlay.some(row => row.id === id || row.name === name), false, id)
  }
})

test('the overlay does not insert retired Direct UI rows', () => {
  for (const id of ['tui-app', 'pi-tui-extension-host', 'pi-tui-builtins', 'pi-tui-direct-connection', 'pi-tui-direct-file-upload', 'pi-tui-direct-session-controller']) {
    assert.equal(overlay.some(row => row.id === id), false, `cordis.patch.yml must not insert retired row ${id}`)
  }
})

test('the base keeps the shipped web defaults and the overlay adds no web provider row', () => {
  const web = base.find(row => row.id === 'web')
  assert.ok(web, 'the base must declare the web row')
  assert.equal(web.name, '@deepseek-ai/dsh-web')
  // The shipped base configures ONLY the fetch provider: `web.searchProvider`
  // stays unset (the Host's AUTOMATIC routing state), so no Search provider is
  // pre-pinned by the composition and HTTP fetch is unchanged.
  assert.equal(web.config?.fetchProvider, 'http')
  assert.equal(Object.hasOwn(web.config ?? {}, 'searchProvider'), false)
  // Every web provider row belongs to the base; a TUI copy would be a second
  // provider registry (and `web-deepseek-api` must never be re-mounted here).
  for (const id of ['web', 'web-search-deepseek', 'web-deepseek-api']) {
    assert.equal(overlay.some(row => row.id === id || row.name === base.find(row => row.id === id)?.name), false, `cordis.patch.yml must not insert a \`${id}\` row`)
  }
})

test('the base owns the disabled preset registry row and the overlay enables the deployment default on the host plane', () => {
  const baseRegistry = base.find(row => row.id === 'agent-preset-registry')
  assert.ok(baseRegistry, 'the base must declare the agent-preset-registry row')
  assert.equal(baseRegistry.name, '@deepseek-ai/dsh-agent-preset-registry')
  assert.equal(baseRegistry.disabled, true, 'the rc.2 base ships the agent-preset-registry row disabled')
  assert.equal(overlay.some(row => row.id === 'agent-preset-registry'), false,
    'the overlay must not insert a second registry row over the base-owned row')
  const overrides = overlayDocument.filter(entry => entry?.insert === undefined && entry?.id === 'agent-preset-registry')
  assert.equal(overrides.length, 1, 'the overlay must declare exactly one top-level agent-preset-registry override')
  assert.equal(overrides[0].name, undefined, 'the in-place override must not re-declare the package')
  assert.equal(overrides[0].disabled, false, 'the overlay enables the base-owned registry row')
  assert.equal((overrides[0].config ?? {}).default, 'standard',
    'the deployment default must stay standard unless a deliberate change says otherwise')
})

test('every overlay row this checkout declares locally resolves from it', () => {
  // Rows the dsh Host resolves from its own installation (the base-owned seams
  // and `cordis-host-runner`) are deliberately NOT local dependencies, so they
  // are out of scope here. For every row this checkout DOES declare, the exact
  // name — including a subpath export — must resolve: a patch row naming an
  // unresolvable module is a boot-time row failure.
  const declared = { ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.devDependencies }
  const checked = []
  for (const row of overlay) {
    if (typeof row.name !== 'string' || !row.name.startsWith('@deepseek-ai/dsh-')) continue
    const packageName = row.name.split('/').slice(0, 2).join('/')
    if (!(packageName in declared)) continue
    assert.doesNotThrow(() => import.meta.resolve(row.name), `the \`${row.id}\` row must resolve: ${row.name}`)
    checked.push(row.name)
  }
  assert.ok(checked.length > 0, 'the overlay must declare at least one locally installed row')
})
