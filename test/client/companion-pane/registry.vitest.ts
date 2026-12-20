import assert from 'node:assert/strict'
import { test } from 'vitest'
import { isTernTerminal as fromClient } from '../../../src/client/tern-identity.ts'
import {
  DEFAULT_HOST_ORDER,
  MULTIPLEXER_MARKERS,
  createDefaultPaneHostAdapters,
  hasActiveMultiplexer,
  probePaneHost,
  selectCandidateAdapters,
} from '../../../src/client/companion-pane/registry.ts'
import type {
  PaneHandle,
  PaneHostAdapter,
  PaneHostId,
  PaneHostProbeResult,
  PaneHostTier,
  PaneSplitRequest,
} from '../../../src/client/companion-pane/types.ts'
import { isTernTerminal as fromTui } from '../../../src/tui/terminal/tern.ts'

function probeResult(host: PaneHostId, tier: PaneHostTier): PaneHostProbeResult {
  return {
    host,
    tier,
    anchorPaneId: 'anchor',
    capabilities: {
      supportsSizePercent: false,
      supportsSplitFromAnchor: false,
      supportsInPlaceReplace: false,
      supportsNoFocus: false,
    },
  }
}

function fakeAdapter(
  id: PaneHostId,
  tier: PaneHostTier,
  matches: boolean,
  probe: () => Promise<PaneHostProbeResult | undefined>,
): PaneHostAdapter {
  return {
    id,
    tier,
    matchesEnvironment: () => matches,
    probe,
    split: async (): Promise<PaneHandle> => ({ host: id, paneId: 'p' }),
    isAlive: async () => true,
    focus: async () => {},
    close: async () => {},
  }
}

function allFakeAdapters(matches: Partial<Record<PaneHostId, boolean>> = {}): PaneHostAdapter[] {
  const specs: readonly [PaneHostId, PaneHostTier][] = [
    ['tmux', 'multiplexer'],
    ['zellij', 'multiplexer'],
    ['herdr-app', 'terminal'],
    ['tern', 'terminal'],
    ['rex', 'terminal'],
    ['wezterm', 'terminal'],
  ]
  return specs.map(([id, tier]) => fakeAdapter(
    id,
    tier,
    matches[id] ?? true,
    async () => probeResult(id, tier),
  ))
}

test('a non-empty multiplexer marker blocks every terminal-tier host, including explicit selection', () => {
  for (const marker of MULTIPLEXER_MARKERS) {
    const env: NodeJS.ProcessEnv = { [marker]: 'active' }
    assert.equal(hasActiveMultiplexer(env), true)
    const adapters = allFakeAdapters()
    assert.deepEqual(
      selectCandidateAdapters(adapters, env, 'auto').map(adapter => adapter.id),
      ['tmux', 'zellij'],
    )
    for (const host of ['wezterm', 'tern', 'rex', 'herdr-app'] as const) {
      assert.deepEqual(selectCandidateAdapters(adapters, env, host), [], `${marker} blocks explicit ${host}`)
    }
    assert.deepEqual(
      selectCandidateAdapters(adapters, env, 'wezterm').map(adapter => adapter.id),
      [],
    )
  }
})

test('empty multiplexer marker strings do not trigger the fence', () => {
  const env: NodeJS.ProcessEnv = { TMUX: '', ZELLIJ: '', STY: '' }
  assert.equal(hasActiveMultiplexer(env), false)
  assert.deepEqual(
    selectCandidateAdapters(allFakeAdapters(), env, 'auto').map(adapter => adapter.id),
    ['herdr-app', 'tern', 'rex', 'wezterm'],
  )
  assert.deepEqual(
    selectCandidateAdapters(allFakeAdapters(), env, 'wezterm').map(adapter => adapter.id),
    ['wezterm'],
  )
})

test('auto selection follows the frozen priority order in each tier', () => {
  const multiplexerEnv: NodeJS.ProcessEnv = { TMUX: '/tmp/tmux', ZELLIJ: '0' }
  assert.deepEqual(
    selectCandidateAdapters(allFakeAdapters(), multiplexerEnv, 'auto').map(adapter => adapter.id),
    ['tmux', 'zellij'],
  )
  const terminalEnv: NodeJS.ProcessEnv = { HC_TERMINAL_ID: 't', TERM_PROGRAM: 'tern' }
  assert.deepEqual(
    selectCandidateAdapters(allFakeAdapters(), terminalEnv, 'auto').map(adapter => adapter.id),
    ['herdr-app', 'tern', 'rex', 'wezterm'],
  )
  assert.deepEqual([...DEFAULT_HOST_ORDER], ['tmux', 'zellij', 'herdr-app', 'tern', 'rex', 'wezterm'])
})

test('a failing inner multiplexer probe returns no host without leaking to an outer terminal', async () => {
  const env: NodeJS.ProcessEnv = { ZELLIJ: '0', ZELLIJ_PANE_ID: '3', WEZTERM_PANE: '1', WEZTERM_UNIX_SOCKET: '/sock' }
  let weztermProbed = 0
  const adapters = [
    fakeAdapter('zellij', 'multiplexer', true, async () => undefined),
    fakeAdapter('wezterm', 'terminal', true, async () => {
      weztermProbed += 1
      return probeResult('wezterm', 'terminal')
    }),
  ]
  assert.equal(await probePaneHost(adapters, env, 'auto'), undefined)
  assert.equal(await probePaneHost(adapters, env, 'wezterm'), undefined)
  assert.equal(weztermProbed, 0)
})

test('probePaneHost returns the first successful candidate and propagates cancellation', async () => {
  const env: NodeJS.ProcessEnv = {}
  let secondProbed = false
  const adapters = [
    fakeAdapter('herdr-app', 'terminal', true, async () => undefined),
    fakeAdapter('tern', 'terminal', true, async () => probeResult('tern', 'terminal')),
    fakeAdapter('rex', 'terminal', true, async () => {
      secondProbed = true
      return probeResult('rex', 'terminal')
    }),
  ]
  const resolved = await probePaneHost(adapters, env, 'auto')
  assert.equal(resolved?.adapter.id, 'tern')
  assert.equal(secondProbed, false)

  const cancellation = Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'ABORT_ERR' })
  const cancelling = [
    fakeAdapter('herdr-app', 'terminal', true, async () => { throw cancellation }),
  ]
  await assert.rejects(probePaneHost(cancelling, env, 'auto'), error => error === cancellation)
})

test('isTernTerminal has one implementation shared by client and TUI exports', () => {
  assert.equal(fromClient, fromTui)
})

test('the default adapter registry contains all six hosts in priority order', () => {
  const adapters = createDefaultPaneHostAdapters({
    env: {},
    exec: async () => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
      timedOut: false,
      notFound: true,
    }),
  })
  assert.deepEqual(adapters.map(adapter => adapter.id), [...DEFAULT_HOST_ORDER])
  assert.deepEqual(
    adapters.map(adapter => adapter.tier),
    ['multiplexer', 'multiplexer', 'terminal', 'terminal', 'terminal', 'terminal'],
  )
})
