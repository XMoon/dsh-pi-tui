import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  COMPANION_SETTINGS_DEFAULTS,
  parseCompanionSettings,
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
