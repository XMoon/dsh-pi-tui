import assert from 'node:assert/strict'
import { test } from 'vitest'
import type {
  ActionCardDecision,
  ActionCardProposal,
  ActionCardView,
} from '@deepseek-ai/dsh-action-cards/types'
import type { RecommendationDetails } from '@deepseek-ai/dsh-plugin-recommendations/types'
import {
  proposalForTurn,
  projectActionCardState,
  resolveLocalizedText,
  stripActionCardFences,
} from '../../src/tui/presentation/action-cards.ts'

const PLUGIN = '@deepseek-ai/dsh-plugin-github'

function pluginProposal(overrides: Partial<ActionCardProposal> = {}): ActionCardProposal {
  return {
    cardId: 'assistant-1' as ActionCardProposal['cardId'],
    turn: 1,
    action: 'enable_official_plugin',
    title: 'GitHub MCP',
    brief: 'Manage issues and pull requests.',
    details: { name: PLUGIN },
    ...overrides,
  }
}

function available(overrides: Partial<Extract<RecommendationDetails, { status: 'available' }>> = {}) {
  return {
    status: 'available' as const,
    title: { en: 'GitHub MCP', zh: 'GitHub MCP 中文' },
    description: { en: 'Manage issues, pull requests and CI runs from chat.', zh: '从对话管理议题、拉取请求和 CI。' },
    enabled: false,
    ...overrides,
  }
}

function decision(phase: string, data?: Record<string, string | readonly string[]>): ActionCardDecision {
  return {
    cardId: 'assistant-1' as ActionCardDecision['cardId'],
    action: 'enable_official_plugin',
    phase,
    ...(data === undefined ? {} : { data: data as ActionCardDecision['data'] }),
  }
}

test('stripActionCardFences mirrors official fences and preserves ordinary Markdown', () => {
  assert.equal(stripActionCardFences('plain **answer**\nno cards'), 'plain **answer**\nno cards')
  const ordinaryCode = 'before\n```ts\nconst n = 1\n```\nafter'
  assert.equal(stripActionCardFences(ordinaryCode), ordinaryCode)
  assert.equal(
    stripActionCardFences([
      'Intro.',
      '',
      '```action-card',
      '{"action":"enable_official_plugin"}',
      '```',
      '',
      'Outro.',
    ].join('\n')),
    'Intro.\n\nOutro.',
  )
  assert.equal(
    stripActionCardFences([
      '1. Item:',
      '',
      '   ~~~ACTION-CARD title',
      '   {"hidden":true}',
      '   ~~~',
      '   kept detail',
    ].join('\n')),
    '1. Item:\n\n   kept detail',
  )
  assert.equal(
    stripActionCardFences('Streaming:\n````action-card\n{"partial":'),
    'Streaming:',
  )
  const otherFenceWithActionWord = [
    '```js',
    '```action-card',
    'const kept = true',
    '```',
    'Visible.',
  ].join('\n')
  assert.equal(stripActionCardFences(otherFenceWithActionWord), otherFenceWithActionWord)
  assert.equal(stripActionCardFences('   ```action-card\n   {}\n   ```'), '')
  assert.equal(stripActionCardFences('    ```action-card\n    {}\n    ```'), '    ```action-card\n    {}\n    ```')
})

test('proposalForTurn chooses the lexicographically lowest card id of that turn', () => {
  const view = {
    proposals: {
      z: pluginProposal({ cardId: 'z' as ActionCardProposal['cardId'], turn: 2 }),
      b: pluginProposal({ cardId: 'b' as ActionCardProposal['cardId'], turn: 1 }),
      a: pluginProposal({ cardId: 'a' as ActionCardProposal['cardId'], turn: 1 }),
    },
    decisions: {},
  } as ActionCardView
  assert.equal(proposalForTurn(view, 1)?.cardId, 'a')
  assert.equal(proposalForTurn(view, 2)?.cardId, 'z')
  assert.equal(proposalForTurn(view, 3), undefined)
  assert.equal(proposalForTurn(undefined, 1), undefined)
})

test('resolveLocalizedText follows locale, English, first non-empty and strips terminal controls', () => {
  assert.equal(resolveLocalizedText('Verbatim'), 'Verbatim')
  assert.equal(resolveLocalizedText({ en: 'Hello', zh: '\u001b[31m你好' }, 'zh-CN'), '你好')
  assert.equal(resolveLocalizedText({ en: 'Hello', zh: '你好' }, 'fr'), 'Hello')
  assert.equal(resolveLocalizedText({ en: '', fr: 'Bonjour', de: 'Hallo' }, 'de'), 'Hallo')
  assert.equal(resolveLocalizedText({ en: '' }, 'en'), '')
})

test('projectActionCardState derives available/installable actions and Details gating', () => {
  const availableState = projectActionCardState(
    pluginProposal(),
    undefined,
    available(),
    undefined,
    undefined,
    undefined,
    false,
  )
  assert.equal(availableState.kind, 'plugin')
  assert.equal(availableState.headerContext, 'Action card · official')
  assert.equal(availableState.title, 'GitHub MCP')
  assert.equal(availableState.packageName, PLUGIN)
  assert.equal(availableState.description, 'Manage issues, pull requests and CI runs from chat.')
  assert.equal(availableState.headerAction?.id, 'details')
  assert.deepEqual(availableState.actions.map(action => [action.id, action.verb, action.label]), [
    ['enable', 'enable', 'Enable'],
    ['dismiss', 'dismiss', 'Not now'],
  ])
  assert.equal(availableState.status, undefined)
  assert.equal(JSON.stringify(availableState).includes('[Official]'), false)

  const installable: RecommendationDetails = {
    status: 'installable',
    title: { en: 'Official Connector' },
    description: { en: 'Connect your account.' },
    icon: 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%221%22%20height%3D%221%22%2F%3E',
  }
  const installableState = projectActionCardState(pluginProposal(), undefined, installable, undefined, undefined, undefined, false)
  assert.equal(installableState.headerAction, undefined)
  assert.equal(installableState.title, 'Official Connector')
  assert.deepEqual(installableState.actions.map(action => action.label), ['Install & enable', 'Not now'])
  assert.equal(installableState.actions[0]?.id, 'enable')
})

test('projectActionCardState handles build-blocked, settled, already-enabled and connector states', () => {
  const installable: RecommendationDetails = {
    status: 'installable',
    title: { en: 'Native Helper' },
    description: { en: 'Runs locally.' },
    icon: 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%221%22%20height%3D%221%22%2F%3E',
  }
  const blocked = projectActionCardState(
    pluginProposal(),
    decision('failed', { pendingBuilds: ['pkg-a', 'pkg-b'] }),
    installable,
    undefined,
    undefined,
    undefined,
    false,
  )
  assert.equal(blocked.headerAction, undefined)
  assert.deepEqual(blocked.pendingBuilds, ['pkg-a', 'pkg-b'])
  assert.equal(blocked.status, '‣ Build scripts require approval (2 packages)')
  assert.equal(blocked.statusTone, 'warning')
  assert.deepEqual(blocked.actions.map(action => [action.id, action.verb, action.label]), [
    ['approve', 'approve', 'Allow scripts & install'],
    ['dismiss', 'dismiss', 'Not now'],
  ])

  const enabled = projectActionCardState(
    pluginProposal(),
    decision('enabled', { application: 'restart-required' }),
    available({ enabled: true }),
    undefined,
    undefined,
    undefined,
    false,
  )
  assert.equal(enabled.status, '‣ Enabled — restart DSH to apply')
  assert.equal(enabled.statusTone, 'warning')
  assert.equal(enabled.settled, true)
  assert.equal(enabled.actions.length, 0)

  const already = projectActionCardState(pluginProposal(), undefined, available({ enabled: true }), undefined, undefined, undefined, false)
  assert.equal(already.status, '‣ Already enabled')
  assert.equal(already.statusTone, 'textDim')
  assert.equal(already.actions.length, 0)

  const connector = projectActionCardState(
    pluginProposal(),
    decision('enabled'),
    available({ enabled: true, connector: true }),
    undefined,
    undefined,
    undefined,
    false,
  )
  assert.equal(connector.settled, true)
  assert.equal(connector.status, '‣ Enabled')
  assert.equal(connector.statusTone, 'textDim')
  assert.deepEqual(connector.actions.map(action => [action.kind, action.label]), [['connect', 'Connect']])
})

test('projectActionCardState keeps archived roots read-only and refuses refused lookups', () => {
  const archived = projectActionCardState(
    pluginProposal(),
    decision('failed'),
    { status: 'refused', reason: 'not-live-root' },
    undefined,
    undefined,
    undefined,
    false,
  )
  assert.equal(archived.readOnly, true)
  assert.equal(archived.status, '‣ Failed')
  assert.equal(archived.statusTone, 'textDim')
  assert.equal(archived.error, undefined)
  assert.equal(archived.headerAction, undefined)
  assert.equal(archived.actions.length, 0)

  for (const reason of ['unknown', 'unavailable', 'closing'] as const) {
    const refused = projectActionCardState(
      pluginProposal(),
      undefined,
      { status: 'refused', reason },
      undefined,
      undefined,
      undefined,
      false,
    )
    assert.equal(refused.readOnly, false)
    assert.equal(refused.statusTone, 'error')
    assert.equal(refused.actions.some(action => action.id === 'enable'), false)
    assert.deepEqual(refused.actions.map(action => action.id), ['retry-lookup', 'dismiss'])
  }
  const lost = projectActionCardState(pluginProposal(), undefined, null, undefined, undefined, undefined, false)
  assert.equal(lost.status, '‣ Lookup failed')
  assert.equal(lost.statusTone, 'error')
  assert.equal(lost.actions.some(action => action.id === 'enable'), false)
  assert.deepEqual(lost.actions.map(action => action.id), ['retry-lookup', 'dismiss'])
})

test('projectActionCardState keeps settled decisions, unknown kinds and working/error states stable', () => {
  const settled = projectActionCardState(
    pluginProposal(),
    decision('dismissed'),
    available({ enabled: false }),
    undefined,
    undefined,
    undefined,
    false,
  )
  assert.equal(settled.settled, true)
  assert.equal(settled.status, '‣ Dismissed')
  assert.equal(settled.actions.some(action => action.id === 'enable' || action.id === 'dismiss'), false)

  const fallback = projectActionCardState(
    pluginProposal({ action: 'create_page' }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
  )
  assert.equal(fallback.kind, 'fallback')
  assert.equal(fallback.headerContext, 'Action card')
  assert.equal(fallback.title, 'GitHub MCP')
  assert.equal(fallback.description, 'Manage issues and pull requests.')
  assert.deepEqual(fallback.actions.map(action => [action.kind, action.verb, action.label]), [['act', 'dismiss', 'Not now']])

  const dismissedFallback = projectActionCardState(
    pluginProposal({ action: 'create_page' }),
    { cardId: 'assistant-1' as ActionCardDecision['cardId'], action: 'create_page', phase: 'dismissed' },
    undefined,
    undefined,
    undefined,
    undefined,
    false,
  )
  assert.equal(dismissedFallback.status, '‣ Dismissed')
  assert.equal(dismissedFallback.actions.length, 0)

  const badName = projectActionCardState(
    pluginProposal({ details: { name: '' } }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
  )
  assert.equal(badName.kind, 'fallback')

  const working = projectActionCardState(pluginProposal(), undefined, available(), undefined, 'enable', undefined, false)
  assert.equal(working.inFlight, true)
  assert.equal(working.status, '‣ Working…')
  assert.equal(working.statusTone, 'textMuted')

  const failed = projectActionCardState(pluginProposal(), decision('failed'), available(), undefined, undefined, undefined, false)
  assert.equal(failed.status, '‣ Failed')
  assert.equal(failed.statusTone, 'error')

  const transport = projectActionCardState(
    pluginProposal(),
    undefined,
    available(),
    undefined,
    undefined,
    'Could not confirm the result.',
    false,
  )
  assert.equal(transport.error, 'Could not confirm the result.')

  const child = projectActionCardState(pluginProposal(), undefined, available(), undefined, undefined, undefined, true)
  assert.equal(child.readOnly, true)
  assert.equal(child.actions.length, 0)
  assert.equal(child.headerAction, undefined)
})
