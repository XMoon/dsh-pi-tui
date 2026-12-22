import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  COMPANION_DISABLED_PANELS_MAX_BYTES,
  COMPANION_DISABLED_PANELS_MAX_ENTRIES,
  COMPANION_SETTINGS_DEFAULTS,
  isCanonicalCompanionPanelId,
  isPanelSplitEnabled,
  parseDisabledPanels,
  parseCompanionSettings,
  serializeDisabledPanels,
} from '../../../src/app/companion/settings.ts'

const HOSTS = ['tmux', 'zellij', 'wezterm', 'tern', 'rex', 'herdr-app'] as const

test('parseCompanionSettings resolves absent and malformed values to defaults', () => {
  assert.deepEqual(parseCompanionSettings(), COMPANION_SETTINGS_DEFAULTS)
  assert.deepEqual(parseCompanionSettings({}), COMPANION_SETTINGS_DEFAULTS)
  assert.deepEqual(parseCompanionSettings({
    companionOpenMode: 'invalid',
    companionHost: 'kitty',
    companionMinColumns: '120px',
    companionSplitPercent: '45.5',
  }), COMPANION_SETTINGS_DEFAULTS)
  assert.deepEqual(parseCompanionSettings({
    companionOpenMode: '',
    companionHost: '',
    companionMinColumns: '-10',
    companionSplitPercent: '',
  }), COMPANION_SETTINGS_DEFAULTS)
})

test('parseCompanionSettings accepts every documented mode, host and boundary', () => {
  for (const openMode of ['auto', 'split', 'fullscreen'] as const) {
    assert.equal(parseCompanionSettings({ companionOpenMode: openMode }).openMode, openMode)
  }
  for (const host of HOSTS) {
    assert.equal(parseCompanionSettings({ companionHost: host }).host, host)
  }
  assert.equal(parseCompanionSettings({
    companionOpenMode: 'split',
    companionHost: 'rex',
    companionMinColumns: '80',
    companionSplitPercent: '25',
  }).minColumns, 80)
  assert.equal(parseCompanionSettings({ companionMinColumns: '300', companionSplitPercent: '65' }).minColumns, 300)
  assert.equal(parseCompanionSettings({ companionSplitPercent: '65' }).splitPercent, 65)
  assert.equal(parseCompanionSettings({ companionMinColumns: ' 150 ' }).minColumns, 150)
})

test('parseCompanionSettings rejects out-of-range and non-decimal values', () => {
  for (const value of ['79', '301', '120.5', '-10', '', '  ', '120px']) {
    assert.equal(parseCompanionSettings({ companionMinColumns: value }).minColumns, 120, value)
  }
  for (const value of ['24', '66', '45.1', '-1', '', '  ', '45%']) {
    assert.equal(parseCompanionSettings({ companionSplitPercent: value }).splitPercent, 45, value)
  }
})

test('canonical companion panel ids accept the four built-ins and encoded plugin ids only', () => {
  for (const id of ['terminal', 'job', 'subagent', 'side']) {
    assert.equal(isCanonicalCompanionPanelId(id), true, id)
  }
  for (const id of [
    'ext:acme/tool',
    'ext:acme%20corp/tool.v1',
    'ext:acme/panel_1',
    'ext:%E4%B8%AD%E6%96%87/panel-1',
  ]) {
    assert.equal(isCanonicalCompanionPanelId(id), true, id)
  }
  for (const id of [
    '',
    'Terminal',
    'ext:',
    'ext:owner',
    'ext:owner/',
    'ext:/id',
    'ext:owner/id/extra',
    'ext:%ZZ/id',
    'ext:owner/%ZZ',
    'ext:owner/Bad',
    'ext:owner/-bad',
    'ext:owner/bad id',
    `ext:owner/${'a'.repeat(65)}`,
    'ext:owner/id\x00',
    'ext:owner/id\n',
    'ext:owner/id\x7f',
    'ext:owner/id\x80',
    'ext:%00/id',
  ]) {
    assert.equal(isCanonicalCompanionPanelId(id), false, JSON.stringify(id))
  }
})

test('disabled panel parsing trims, deduplicates and fails closed on malformed tokens', () => {
  assert.deepEqual([...parseDisabledPanels(undefined)], [])
  assert.deepEqual([...parseDisabledPanels('')], [])
  assert.deepEqual([...parseDisabledPanels(' , , ') ], [])
  assert.deepEqual(
    [...parseDisabledPanels(' terminal , job , invalid , ext:acme/tool , terminal ')],
    ['terminal', 'job', 'ext:acme/tool'],
  )
  assert.deepEqual([...parseDisabledPanels('job,\x00,subagent\x7f,\x80,ext:%ZZ/none')], ['job'])
})

test('disabled panel serialization canonicalizes, sorts and enforces both write caps', () => {
  assert.equal(serializeDisabledPanels([]), '')
  assert.equal(
    serializeDisabledPanels([' side ', 'job', 'terminal', 'job', 'bogus', 'ext:acme/tool']),
    'ext:acme/tool,job,side,terminal',
  )
  const maxEntries = Array.from({ length: COMPANION_DISABLED_PANELS_MAX_ENTRIES }, (_, index) =>
    `ext:o/p${String(index)}`)
  assert.equal(serializeDisabledPanels(maxEntries).split(',').length, COMPANION_DISABLED_PANELS_MAX_ENTRIES)
  assert.throws(
    () => serializeDisabledPanels([...maxEntries, 'ext:o/p-overflow']),
    RangeError,
  )
  const longOwner = 'o'.repeat(60)
  const longId = 'p'.repeat(64)
  const bytesOverCap = Array.from({ length: 64 }, (_, index) =>
    `ext:${longOwner}/${longId.slice(0, 60)}${String(index).padStart(4, '0')}`)
  assert.ok(bytesOverCap.length <= COMPANION_DISABLED_PANELS_MAX_ENTRIES)
  const serializedBytes = bytesOverCap.join(',').length
  assert.ok(serializedBytes > COMPANION_DISABLED_PANELS_MAX_BYTES, 'fixture exceeds the byte cap')
  assert.throws(() => serializeDisabledPanels(bytesOverCap), RangeError)
})

test('disabled panel preferences default enabled and round-trip through parseCompanionSettings', () => {
  const defaults = parseCompanionSettings()
  assert.equal(isPanelSplitEnabled(defaults, 'job'), true)
  assert.equal(isPanelSplitEnabled(defaults, 'ext:future/panel'), true)

  const parsed = parseCompanionSettings({ companionDisabledPanels: 'job,ext:acme/tool,invalid' })
  assert.deepEqual([...parsed.disabledPanels], ['job', 'ext:acme/tool'])
  assert.equal(isPanelSplitEnabled(parsed, 'job'), false)
  assert.equal(isPanelSplitEnabled(parsed, 'ext:acme/tool'), false)
  assert.equal(isPanelSplitEnabled(parsed, 'subagent'), true)
  assert.equal(isPanelSplitEnabled(parsed, 'ext:new/panel'), true)
})
