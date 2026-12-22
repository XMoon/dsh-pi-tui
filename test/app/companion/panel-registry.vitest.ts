import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  BUILTIN_COMPANION_PANELS,
  createCompanionPanelCatalog,
  type CompanionPanelDescriptor,
  type CompanionPanelPluginSource,
} from '../../../src/app/companion/panel-registry.ts'

function pluginPanel(
  panelId: string,
  order: number,
  owner = 'acme',
): CompanionPanelDescriptor {
  return {
    panelId,
    source: 'plugin',
    owner,
    label: panelId,
    slotClass: 'interactive',
    order,
  }
}

test('built-in companion panels expose the frozen four-panel catalog metadata', () => {
  assert.equal(Object.isFrozen(BUILTIN_COMPANION_PANELS), true)
  assert.deepEqual(
    BUILTIN_COMPANION_PANELS.map(panel => [panel.panelId, panel.source, panel.slotClass, panel.order]),
    [
      ['terminal', 'builtin', 'interactive', 10],
      ['job', 'builtin', 'readonly-inspector', 20],
      ['subagent', 'builtin', 'interactive', 30],
      ['side', 'builtin', 'interactive', 40],
    ],
  )
  for (const panel of BUILTIN_COMPANION_PANELS) {
    assert.equal(Object.isFrozen(panel), true)
    assert.equal(typeof panel.label, 'string')
    assert.equal(typeof panel.description, 'string')
  }
})

test('the built-in catalog resolves by id and lists deterministically without a plugin source', () => {
  const catalog = createCompanionPanelCatalog()
  assert.deepEqual(catalog.list().map(panel => panel.panelId), ['terminal', 'job', 'subagent', 'side'])
  assert.equal(catalog.get('job')?.label, 'Background Jobs')
  assert.equal(catalog.get('missing'), undefined)
  const first = catalog.list()
  const second = catalog.list()
  assert.notEqual(first, second, 'each list call returns a fresh deterministic projection')
  assert.equal(typeof catalog.subscribe(() => {}), 'function')
})

test('a plugin source merges after built-ins with order and panelId tie-breaks', () => {
  const pluginPanels: CompanionPanelDescriptor[] = [
    pluginPanel('ext:acme/zeta', 5),
    pluginPanel('ext:acme/alpha', 20),
    pluginPanel('ext:acme/beta', 20),
    pluginPanel('ext:other/aardvark', 20),
  ]
  const getCalls: string[] = []
  let listened = 0
  let unsubscribed = 0
  const pluginSource: CompanionPanelPluginSource = {
    list: () => pluginPanels,
    get: (panelId) => {
      getCalls.push(panelId)
      return pluginPanels.find(panel => panel.panelId === panelId)
    },
    subscribe: (listener) => {
      listened += 1
      listener()
      return () => { unsubscribed += 1 }
    },
  }
  const catalog = createCompanionPanelCatalog(pluginSource)
  assert.deepEqual(
    catalog.list().map(panel => panel.panelId),
    [
      'terminal', 'job', 'subagent', 'side',
      'ext:acme/zeta',
      'ext:acme/alpha',
      'ext:acme/beta',
      'ext:other/aardvark',
    ],
  )
  assert.equal(catalog.get('terminal')?.source, 'builtin')
  assert.equal(getCalls.length, 0, 'built-in ids never reach the plugin source')
  assert.equal(catalog.get('ext:acme/alpha')?.panelId, 'ext:acme/alpha')
  assert.deepEqual(getCalls, ['ext:acme/alpha'])

  const unsubscribe = catalog.subscribe(() => {})
  assert.equal(listened, 1)
  unsubscribe()
  assert.equal(unsubscribed, 1)
})
