import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import { createHerdrAppPaneHostAdapter } from '../../../src/client/companion-pane/adapters/herdr-app.ts'
import { createRexPaneHostAdapter, isForbiddenRexGuiBinary } from '../../../src/client/companion-pane/adapters/rex.ts'
import { createTernPaneHostAdapter } from '../../../src/client/companion-pane/adapters/tern.ts'
import {
  createTmuxPaneHostAdapter,
  escapeTmuxArg,
  escapeTmuxCwd,
} from '../../../src/client/companion-pane/adapters/tmux.ts'
import { createWeztermPaneHostAdapter } from '../../../src/client/companion-pane/adapters/wezterm.ts'
import {
  createZellijPaneHostAdapter,
  normalizeZellijPaneId,
  parseZellijVersion,
} from '../../../src/client/companion-pane/adapters/zellij.ts'
import {
  createPaneExecFile,
  defaultIsRegularFile,
  findPathCandidates,
  sanitizePaneTitle,
} from '../../../src/client/companion-pane/exec.ts'
import {
  PaneHostError,
  type PaneAdapterDeps,
  type PaneExecFile,
  type PaneExecResult,
  type PaneHandle,
  type PaneHostAdapter,
  type PaneHostId,
  type PaneSplitRequest,
} from '../../../src/client/companion-pane/types.ts'
import { cancellationError, isCancellation } from '../../../src/runtime/process/tasks.ts'
import { testLifecycle } from '../../support/temp-lifecycle.ts'

interface ExecCall {
  readonly file: string
  readonly args: readonly string[]
  readonly options: { readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number; readonly signal?: AbortSignal }
}

type ExecHandler = (call: ExecCall) => PaneExecResult | Promise<PaneExecResult>

function scripted(handler: ExecHandler): { readonly exec: PaneExecFile; readonly calls: ExecCall[] } {
  const calls: ExecCall[] = []
  const exec: PaneExecFile = async (file, args, options) => {
    const call: ExecCall = { file, args: [...args], options }
    calls.push(call)
    return await handler(call)
  }
  return { exec, calls }
}

const ok = (stdout = '', stderr = ''): PaneExecResult => ({
  exitCode: 0,
  stdout,
  stderr,
  timedOut: false,
  notFound: false,
})
const fail = (exitCode: number, stderr = '', stdout = ''): PaneExecResult => ({
  exitCode,
  stdout,
  stderr,
  timedOut: false,
  notFound: false,
})
const timed = (stdout = '', stderr = ''): PaneExecResult => ({
  exitCode: null,
  stdout,
  stderr,
  timedOut: true,
  notFound: false,
})

async function expectHostError(
  promise: Promise<unknown>,
  host: PaneHostId,
  code: PaneHostError['code'],
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof PaneHostError, `expected PaneHostError, got ${String(error)}`)
    assert.equal(error.host, host)
    assert.equal(error.code, code)
    return true
  })
}

test('shared exec helpers reject directories, walk PATH delimiters and sanitize titles', () => {
  assert.equal(defaultIsRegularFile(fileURLToPath(import.meta.url)), true)
  assert.equal(defaultIsRegularFile(process.cwd()), false)
  assert.deepEqual(
    findPathCandidates('tool', { PATH: '/a::/b:/a:/c' }, path => path === '/a/tool' || path === '/b/tool' || path === '/c/tool'),
    ['/a/tool', '/b/tool', '/c/tool'],
  )
  assert.deepEqual(
    findPathCandidates('tool', { PATH: '/a;/b' }, path => path === '/a/tool' || path === '/b/tool', ';'),
    ['/a/tool', '/b/tool'],
  )
  assert.deepEqual(findPathCandidates('tool', { PATH: '' }, () => true), [])
  assert.equal(sanitizePaneTitle(undefined), undefined)
  assert.equal(sanitizePaneTitle(' \n\t\x00 '), undefined)
  assert.equal(sanitizePaneTitle('  Job\nOutput\x07  '), 'JobOutput')
  assert.equal(sanitizePaneTitle('x'.repeat(90) + '\n')?.length, 80)
})

test('createPaneExecFile keeps cancellation distinct from timeout and reports exit and ENOENT', async () => {
  const exec = createPaneExecFile()
  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(
    exec(process.execPath, ['-e', '0'], { env: process.env, timeoutMs: 1000, signal: preAborted.signal }),
    error => isCancellation(error),
  )

  const controller = new AbortController()
  const running = exec(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)'], {
    env: process.env,
    timeoutMs: 5000,
    signal: controller.signal,
  })
  controller.abort()
  await assert.rejects(running, error => isCancellation(error))

  const timedOut = await exec(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)'], {
    env: process.env,
    timeoutMs: 100,
  })
  assert.equal(timedOut.timedOut, true)
  assert.equal(timedOut.exitCode, null)

  const exited = await exec(process.execPath, ['-e', 'process.exit(7)'], { env: process.env, timeoutMs: 1000 })
  assert.equal(exited.exitCode, 7)
  assert.equal(exited.timedOut, false)

  const missing = await exec('/definitely/not/a/real/companion-command', [], { env: process.env, timeoutMs: 500 })
  assert.equal(missing.notFound, true)
  assert.equal(missing.errorCode, 'ENOENT')
})

test('tmux escapes cwd and separator args and honors the split, probe and pane contracts', async () => {
  assert.equal(escapeTmuxCwd('/work/a#b#'), '/work/a##b##')
  assert.equal(escapeTmuxArg(';'), '\\;')
  assert.equal(escapeTmuxArg('x;'), 'x\\;')
  assert.equal(escapeTmuxArg('a;b'), 'a;b')
  assert.equal(escapeTmuxArg('#foo'), '#foo')

  const { exec, calls } = scripted(call => {
    if (call.args[0] === '-V') return ok('tmux 3.8\n')
    if (call.args[0] === 'list-panes') return ok('%1\n%3\n%7\n')
    if (call.args[0] === 'split-window') return ok('%7\n')
    if (call.args[0] === 'select-pane' || call.args[0] === 'kill-pane') return ok()
    return fail(1)
  })
  const adapter = createTmuxPaneHostAdapter({
    env: { TMUX: '/tmp/tmux-1,1,0', TMUX_PANE: '%3' },
    exec,
  })
  assert.equal(adapter.matchesEnvironment(), true)
  assert.deepEqual(await adapter.probe(), {
    host: 'tmux',
    tier: 'multiplexer',
    anchorPaneId: '%3',
    capabilities: {
      supportsSizePercent: true,
      supportsSplitFromAnchor: true,
      supportsInPlaceReplace: false,
      supportsNoFocus: true,
    },
    version: 'tmux 3.8',
  })
  const handle = await adapter.split({
    anchorPaneId: '%3',
    direction: 'right',
    sizePercent: 45,
    focus: false,
    cwd: '/work/a#b',
    title: 'ignored by tmux',
    argv: ['node', 'x;'],
  })
  assert.deepEqual(handle, { host: 'tmux', paneId: '%7' })
  assert.deepEqual(calls.at(-1)?.args, [
    'split-window', '-h', '-l', '45%', '-d', '-c', '/work/a##b',
    '-t', '%3', '-P', '-F', '#{pane_id}', '--', 'node', 'x\\;',
  ])
  await adapter.split({
    anchorPaneId: '%3', direction: 'down', focus: true, cwd: '/work', argv: ['node', 'a;b'],
  })
  assert.deepEqual(calls.at(-1)?.args, [
    'split-window', '-v', '-c', '/work', '-t', '%3', '-P', '-F', '#{pane_id}', '--', 'node', 'a;b',
  ])
  assert.equal(await adapter.isAlive(handle), true)
  await adapter.focus(handle)
  assert.deepEqual(calls.at(-1)?.args, ['select-pane', '-t', '%7'])
  await adapter.close(handle)
  assert.deepEqual(calls.at(-1)?.args, ['kill-pane', '-t', '%7'])

  const noSpace = createTmuxPaneHostAdapter({
    env: { TMUX: 'x', TMUX_PANE: '%3' },
    exec: scripted(() => fail(1, 'no space for a new pane')).exec,
  })
  await expectHostError(noSpace.split({
    anchorPaneId: '%3', direction: 'right', focus: true, argv: ['node', 'x'],
  }), 'tmux', 'no-space')

  const missingPane = createTmuxPaneHostAdapter({
    env: { TMUX: 'x', TMUX_PANE: '%3' },
    exec: scripted(call => call.args[0] === '-V' ? ok('tmux 3.8') : ok('%1\n')).exec,
  })
  assert.equal(await missingPane.probe(), undefined)
  const invalidOut = createTmuxPaneHostAdapter({
    env: { TMUX: 'x', TMUX_PANE: '%3' },
    exec: scripted(() => ok('not-a-pane\n')).exec,
  })
  await expectHostError(invalidOut.split({
    anchorPaneId: '%3', direction: 'right', focus: true, argv: ['node', 'x'],
  }), 'tmux', 'invalid-output')
  assert.equal(createTmuxPaneHostAdapter({
    env: { TMUX: '', TMUX_PANE: '%3' },
    exec,
  }).matchesEnvironment(), false)
  const unreachable = createTmuxPaneHostAdapter({
    env: { TMUX: 'x', TMUX_PANE: '%3' },
    exec: scripted(call => call.args[0] === '-V' ? ok('tmux 3.8') : fail(1, 'no server running')).exec,
  })
  assert.equal(await unreachable.probe(), undefined)
})

test('zellij gates versions, propagates focus support and extracts in-place ids by pane diff', async () => {
  assert.equal(normalizeZellijPaneId('5'), 'terminal_5')
  assert.equal(normalizeZellijPaneId('terminal_5'), 'terminal_5')
  assert.equal(normalizeZellijPaneId('plugin_5'), undefined)
  assert.deepEqual(parseZellijVersion('zellij 0.46.1'), [0, 46, 1])
  assert.equal(parseZellijVersion('no version'), undefined)

  for (const [version, accepted, supportsNoFocus] of [
    ['0.43.9', false, false],
    ['0.44.0', true, false],
    ['0.44.3', true, false],
    ['0.45.0', true, true],
    ['0.46.1', true, true],
  ] as const) {
    const panes = JSON.stringify([
      { id: 3, is_plugin: true, exited: false, is_focused: false },
      { id: 3, is_plugin: false, exited: false, is_focused: true },
    ])
    const { exec, calls } = scripted(call => {
      if (call.args[0] === '--version') return ok(`zellij ${version}\n`)
      if (call.args[0] === 'action' && call.args[1] === 'list-panes') return ok(panes)
      if (call.args[0] === 'action' && call.args[1] === 'new-pane') return ok('terminal_5\n')
      return ok()
    })
    const adapter = createZellijPaneHostAdapter({ env: { ZELLIJ: '0', ZELLIJ_PANE_ID: '3' }, exec })
    const probe = await adapter.probe()
    if (!accepted) {
      assert.equal(probe, undefined, `zellij ${version} must be rejected`)
      continue
    }
    assert.ok(probe)
    assert.equal(probe.anchorPaneId, 'terminal_3')
    assert.equal(probe.capabilities.supportsNoFocus, supportsNoFocus)
    await adapter.split({
      anchorPaneId: 'terminal_3', direction: 'right', focus: false, argv: ['node', 'x'],
    })
    const newPane = calls.find(call => call.args[1] === 'new-pane')
    assert.ok(newPane)
    assert.equal(newPane.args.includes('--no-focus'), supportsNoFocus)
  }

  const unprobed = scripted(() => ok('terminal_5\n'))
  const fresh = createZellijPaneHostAdapter({ env: { ZELLIJ: '0', ZELLIJ_PANE_ID: '3' }, exec: unprobed.exec })
  await fresh.split({ anchorPaneId: 'terminal_3', direction: 'right', focus: false, argv: ['node', 'x'] })
  assert.equal(unprobed.calls[0]?.args.includes('--no-focus'), false, 'unprobed 0.44 stays conservative')

  const before = [
    { id: 0, is_plugin: false, exited: false, is_focused: true },
    { id: 5, is_plugin: false, exited: false, is_focused: false },
    { id: 9, is_plugin: true, exited: false, is_focused: true },
  ]
  const after = [
    { id: 0, is_plugin: false, exited: false, is_focused: false },
    { id: 9, is_plugin: false, exited: false, is_focused: true },
    { id: 9, is_plugin: true, exited: false, is_focused: true },
  ]
  let listCalls = 0
  const replace = scripted(call => {
    if (call.args[1] === 'list-panes') {
      listCalls += 1
      return ok(JSON.stringify(listCalls === 1 ? before : after))
    }
    if (call.args[1] === 'new-pane') return ok('')
    return ok()
  })
  const replacer = createZellijPaneHostAdapter({ env: { ZELLIJ: '0', ZELLIJ_PANE_ID: '3' }, exec: replace.exec })
  const replaced = await replacer.split({
    anchorPaneId: 'terminal_3',
    direction: 'right',
    replacePaneId: 'terminal_5',
    cwd: '/work/x',
    title: 'Job\nOutput\x07',
    focus: true,
    argv: ['node', 'job.mjs'],
  })
  assert.deepEqual(replaced, { host: 'zellij', paneId: 'terminal_9' })
  assert.equal(listCalls, 2)
  assert.deepEqual(replace.calls.find(call => call.args[1] === 'new-pane')?.args, [
    'action', 'new-pane', '--in-place', '--close-replaced-pane', '--pane-id', 'terminal_5',
    '--cwd', '/work/x', '-n', 'JobOutput', '--close-on-exit', '--', 'node', 'job.mjs',
  ])

  for (const [label, listResult, expectedCode] of [
    ['nonzero before snapshot', fail(1, 'list failed'), 'command-failed'],
    ['invalid before snapshot', ok('not-json'), 'invalid-output'],
  ] as const) {
    const beforeFailed = scripted(call => call.args[1] === 'new-pane' ? ok('terminal_9\n') : listResult)
    const beforeFailedAdapter = createZellijPaneHostAdapter({
      env: { ZELLIJ: '0', ZELLIJ_PANE_ID: '3' },
      exec: beforeFailed.exec,
    })
    await expectHostError(beforeFailedAdapter.split({
      anchorPaneId: 'terminal_3',
      direction: 'right',
      replacePaneId: 'terminal_5',
      focus: true,
      argv: ['node', 'job.mjs'],
    }), 'zellij', expectedCode)
    assert.equal(beforeFailed.calls.some(call => call.args[1] === 'new-pane'), false,
      `${label}: destructive new-pane never runs without a before snapshot`)
  }

  let afterTimeoutCalls = 0
  const afterTimeout = scripted(call => {
    if (call.args[1] === 'list-panes') {
      afterTimeoutCalls += 1
      return afterTimeoutCalls === 1 ? ok(JSON.stringify(before)) : timed()
    }
    if (call.args[1] === 'new-pane') return ok('')
    return ok()
  })
  const afterTimeoutAdapter = createZellijPaneHostAdapter({
    env: { ZELLIJ: '0', ZELLIJ_PANE_ID: '3' },
    exec: afterTimeout.exec,
  })
  await expectHostError(afterTimeoutAdapter.split({
    anchorPaneId: 'terminal_3',
    direction: 'right',
    replacePaneId: 'terminal_5',
    focus: true,
    argv: ['node', 'job.mjs'],
  }), 'zellij', 'timeout')

  const missingAnchorBefore = [
    { id: 5, is_plugin: false, exited: false, is_focused: false },
  ]
  const anchorSurvivesAfter = [
    { id: 3, is_plugin: false, exited: false, is_focused: true },
    { id: 9, is_plugin: false, exited: false, is_focused: false },
    { id: 9, is_plugin: true, exited: false, is_focused: true },
  ]
  let anchorDiffCalls = 0
  const anchorDiff = scripted(call => {
    if (call.args[1] === 'list-panes') {
      anchorDiffCalls += 1
      return ok(JSON.stringify(anchorDiffCalls === 1 ? missingAnchorBefore : anchorSurvivesAfter))
    }
    if (call.args[1] === 'new-pane') return ok('')
    return ok()
  })
  const anchorDiffAdapter = createZellijPaneHostAdapter({
    env: { ZELLIJ: '0', ZELLIJ_PANE_ID: '3' },
    exec: anchorDiff.exec,
  })
  assert.deepEqual(await anchorDiffAdapter.split({
    anchorPaneId: 'terminal_3',
    direction: 'right',
    replacePaneId: 'terminal_5',
    focus: true,
    argv: ['node', 'job.mjs'],
  }), { host: 'zellij', paneId: 'terminal_9' })

  const plain = scripted(call => call.args[1] === 'new-pane' ? ok('terminal_12\n') : ok(JSON.stringify(before)))
  const plainAdapter = createZellijPaneHostAdapter({ env: { ZELLIJ: '0', ZELLIJ_PANE_ID: '3' }, exec: plain.exec })
  const handle = await plainAdapter.split({
    anchorPaneId: 'terminal_3', direction: 'down', cwd: '/work', title: ' \n ', focus: true, argv: ['node', 'x'],
  })
  assert.deepEqual(handle, { host: 'zellij', paneId: 'terminal_12' })
  assert.deepEqual(plain.calls.at(-1)?.args, [
    'action', 'new-pane', '-d', 'down', '--cwd', '/work', '--close-on-exit', '--', 'node', 'x',
  ])
  await plainAdapter.focus(handle)
  assert.deepEqual(plain.calls.at(-1)?.args, ['action', 'focus-pane-id', 'terminal_12'])
  await plainAdapter.close(handle)
  assert.deepEqual(plain.calls.at(-1)?.args, ['action', 'close-pane', '--pane-id', 'terminal_12'])
  assert.equal(await plainAdapter.isAlive({ host: 'zellij', paneId: 'terminal_5' }), true)
  assert.equal(await plainAdapter.isAlive({ host: 'zellij', paneId: 'terminal_99' }), false)

  const floating = createZellijPaneHostAdapter({
    env: { ZELLIJ: '0', ZELLIJ_PANE_ID: '3' },
    exec: scripted(() => fail(2, 'Cannot split a pane while floating panes are visible')).exec,
  })
  await expectHostError(floating.split({
    anchorPaneId: 'terminal_3', direction: 'right', focus: true, argv: ['node', 'x'],
  }), 'zellij', 'floating-blocked')
})

test('wezterm gates versions, falls back past bad candidates and caches the resolved binary', async () => {
  for (const [version, accepted] of [
    ['wezterm 20230325-000000-aaaaaaaa\n', false],
    ['wezterm 20230326-000000-aaaaaaaa\n', true],
    ['wezterm 20261121-002403-ee6f3044\n', true],
  ] as const) {
    const { exec } = scripted(call => call.args[0] === '--version'
      ? ok(version)
      : ok(JSON.stringify([{ pane_id: 1 }])))
    const adapter = createWeztermPaneHostAdapter({
      env: { WEZTERM_PANE: '1', WEZTERM_UNIX_SOCKET: '/sock', PATH: '/bin' },
      exec,
      platform: 'linux',
      fileExists: path => path === '/bin/wezterm',
    })
    const probe = await adapter.probe()
    if (accepted) {
      assert.ok(probe)
      assert.equal(probe.anchorPaneId, '1')
      assert.equal(probe.capabilities.supportsNoFocus, false)
    } else {
      assert.equal(probe, undefined)
    }
  }

  const fallbackCalls: string[] = []
  const fallback = createWeztermPaneHostAdapter({
    env: { WEZTERM_PANE: '1', WEZTERM_UNIX_SOCKET: '/sock', PATH: '/bad:/good' },
    platform: 'linux',
    fileExists: path => path === '/bad/wezterm' || path === '/good/wezterm',
    exec: async (file, args) => {
      if (args[0] === '--version') {
        fallbackCalls.push(file)
        if (file === '/bad/wezterm') return ok('not a wezterm version')
        return ok('wezterm 20261121-002403-ee6f3044\n')
      }
      return ok(JSON.stringify([{ pane_id: 1 }]))
    },
  })
  const fallbackProbe = await fallback.probe()
  assert.ok(fallbackProbe)
  assert.deepEqual(fallbackCalls, ['/bad/wezterm', '/good/wezterm'])

  const bundleCalls: string[] = []
  const bundle = createWeztermPaneHostAdapter({
    env: { WEZTERM_PANE: '1', WEZTERM_UNIX_SOCKET: '/sock', PATH: '/bad' },
    platform: 'darwin',
    fileExists: path => path === '/bad/wezterm' || path === '/Applications/WezTerm.app/Contents/MacOS/wezterm',
    exec: async (file, args) => {
      if (args[0] === '--version') {
        bundleCalls.push(file)
        return file === '/bad/wezterm' ? fail(1, 'broken') : ok('wezterm 20261121-002403-ee6f3044\n')
      }
      return args.includes('list') ? ok(JSON.stringify([{ pane_id: 1 }])) : ok()
    },
  })
  assert.ok(await bundle.probe())
  assert.deepEqual(bundleCalls, ['/bad/wezterm', '/Applications/WezTerm.app/Contents/MacOS/wezterm'])

  const { exec, calls } = scripted(call => {
    if (call.args[0] === '--version') return ok('wezterm 20261121-002403-ee6f3044\n')
    if (call.args.includes('list')) return ok(JSON.stringify([{ pane_id: 1 }, { pane_id: 2 }]))
    if (call.args.includes('split-pane')) return ok('2\n')
    return ok()
  })
  const adapter = createWeztermPaneHostAdapter({
    env: { WEZTERM_PANE: '1', WEZTERM_UNIX_SOCKET: '/sock', PATH: '/bin' },
    exec,
    platform: 'linux',
    fileExists: path => path === '/bin/wezterm',
  })
  assert.ok(await adapter.probe())
  const handle = await adapter.split({
    anchorPaneId: '1', direction: 'right', sizePercent: 45, cwd: '/work', focus: false, argv: ['node', 'app.js'],
  })
  assert.deepEqual(handle, { host: 'wezterm', paneId: '2' })
  assert.equal(await adapter.isAlive(handle), true)
  await adapter.focus(handle)
  assert.deepEqual(calls.at(-1)?.args, ['cli', '--no-auto-start', 'activate-pane', '--pane-id', '2'])
  await adapter.close(handle)
  assert.deepEqual(calls.at(-1)?.args, ['cli', '--no-auto-start', 'kill-pane', '--pane-id', '2'])
  assert.equal(calls.filter(call => call.args[0] === '--version').length, 1, 'resolvedBin caches --version')
  for (const call of calls.filter(call => call.args[0] !== '--version')) {
    assert.deepEqual(call.args.slice(0, 2), ['cli', '--no-auto-start'])
  }
  assert.deepEqual(calls.find(call => call.args.includes('split-pane'))?.args, [
    'cli', '--no-auto-start', 'split-pane', '--pane-id', '1', '--right', '--percent', '45',
    '--cwd', '/work', '--', 'node', 'app.js',
  ])

  const lazy = scripted(call => call.args[0] === '--version'
    ? ok('wezterm 20261121-002403-ee6f3044\n')
    : ok(JSON.stringify([{ pane_id: 1 }])))
  const lazyAdapter = createWeztermPaneHostAdapter({
    env: { WEZTERM_PANE: '1', WEZTERM_UNIX_SOCKET: '/sock', PATH: '/bin' },
    exec: lazy.exec,
    platform: 'linux',
    fileExists: path => path === '/bin/wezterm',
  })
  assert.equal(await lazyAdapter.isAlive({ host: 'wezterm', paneId: '1' }), true)
  assert.equal(lazy.calls.filter(call => call.args[0] === '--version').length, 1)
  assert.deepEqual(lazy.calls.at(-1)?.args, ['cli', '--no-auto-start', 'list', '--format', 'json'])
})

test('tern carries the explicit window key, parses numeric block ids and tolerates a failed focus', async () => {
  const env: NodeJS.ProcessEnv = { TERM_PROGRAM: 'TERN', TERN_PANE: '5', TERN_WINDOW_KEY: '' }
  const { exec, calls } = scripted(call => {
    if (call.args[0] === 'ls') {
      return ok(JSON.stringify({
        sessions: [{ tabs: [{ blocks: [
          { id: 5, live: true, exited: null },
          { id: 12, live: true, exited: null },
        ] }] }],
      }))
    }
    if (call.args[0] === 'split') return ok(JSON.stringify({ block: 12 }))
    if (call.args[0] === 'focus') return ok(JSON.stringify({ block: 12 }))
    if (call.args[0] === 'close') return ok(JSON.stringify({ block: 12 }))
    return fail(1)
  })
  const adapter = createTernPaneHostAdapter({ env, exec })
  assert.equal(adapter.matchesEnvironment(), true)
  assert.equal(createTernPaneHostAdapter({ env: { TERM_PROGRAM: 'TERN', TERN_PANE: '5' }, exec }).matchesEnvironment(), false)
  assert.equal(createTernPaneHostAdapter({
    env: { TERM_PROGRAM: 'xterm', TERN_PANE: '5', TERN_WINDOW_KEY: '' }, exec,
  }).matchesEnvironment(), false)
  assert.deepEqual(await adapter.probe(), {
    host: 'tern',
    tier: 'terminal',
    anchorPaneId: '5',
    auxId: '',
    capabilities: {
      supportsSizePercent: false,
      supportsSplitFromAnchor: true,
      supportsInPlaceReplace: false,
      supportsNoFocus: true,
    },
  })
  assert.deepEqual(calls[0]?.args, ['ls', '--json', '--window', ''])
  const handle = await adapter.split({
    anchorPaneId: '5', auxId: '', direction: 'right', cwd: '/work', focus: true, argv: ['node', 'app.js'],
  })
  assert.deepEqual(handle, { host: 'tern', paneId: '12', auxId: '' })
  const splitCall = calls.find(call => call.args[0] === 'split')
  assert.deepEqual(splitCall?.args, [
    'split', '5', 'right', '--cwd', '/work', '--json', '--window', '', '--', 'node', 'app.js',
  ])
  const splitArgs = splitCall!.args
  assert.ok(splitArgs.indexOf('--window') < splitArgs.indexOf('--'))
  assert.deepEqual(calls.find(call => call.args[0] === 'focus')?.args, ['focus', '12', '--json', '--window', ''])
  await adapter.focus(handle)
  assert.deepEqual(calls.at(-1)?.args, ['focus', '12', '--json', '--window', ''])
  await adapter.close(handle)
  assert.deepEqual(calls.at(-1)?.args, ['close', '12', '--json', '--window', ''])
  assert.equal(await adapter.isAlive(handle), true)
  assert.deepEqual(calls.at(-1)?.args, ['ls', '--json', '--window', ''])

  const focusFailed = createTernPaneHostAdapter({
    env,
    exec: scripted(call => {
      if (call.args[0] === 'split') return ok(JSON.stringify({ block: 12 }))
      throw new Error('focus failed')
    }).exec,
  })
  assert.deepEqual(await focusFailed.split({
    anchorPaneId: '5', auxId: '', direction: 'right', focus: true, argv: ['node', 'x'],
  }), { host: 'tern', paneId: '12', auxId: '' })

  const focusCancelled = createTernPaneHostAdapter({
    env,
    exec: async (_file, args) => {
      if (args[0] === 'split') return ok(JSON.stringify({ block: 12 }))
      throw cancellationError('cancelled')
    },
  })
  await assert.rejects(focusCancelled.split({
    anchorPaneId: '5', auxId: '', direction: 'right', focus: true, argv: ['node', 'x'],
  }), error => isCancellation(error))

  const exited = createTernPaneHostAdapter({
    env,
    exec: scripted(() => ok(JSON.stringify({
      sessions: [{ tabs: [{ blocks: [{ id: 5, live: true, exited: 0 }] }] }],
    }))).exec,
  })
  assert.equal(await exited.isAlive({ host: 'tern', paneId: '5', auxId: '' }), false)
  await expectHostError(adapter.split({
    anchorPaneId: '5', direction: 'right', focus: true, argv: ['node', 'x'],
  }), 'tern', 'invalid-request')
})

test('rex excludes the GUI binary, walks all candidates, verifies version and keeps its cached binary', async () => {
  assert.equal(isForbiddenRexGuiBinary('/Applications/Rex.app/Contents/MacOS/Rex'), true)
  assert.equal(isForbiddenRexGuiBinary('/Applications/Rex.app/Contents/MacOS/rex'), true)
  assert.equal(isForbiddenRexGuiBinary('C:\\Applications\\Rex.app\\Contents\\MacOS\\Rex'), true)
  assert.equal(isForbiddenRexGuiBinary('/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex'), false)
  assert.equal(isForbiddenRexGuiBinary('/usr/local/bin/rex'), false)

  const { exec, calls } = scripted(call => {
    if (call.args[0] === 'version') {
      if (call.file === '/bad/rex') return ok('not rex')
      return ok('rex 1.0.1\ncommit: fd63\nbuilt: 2026\napi: revision 31 (supports 0 to 31)\n')
    }
    if (call.args[1] === 'block' && call.args[2] === 'ls') {
      return ok(JSON.stringify({ blocks: [{ block_id: 'block:1' }, { block_id: 'block:2' }] }))
    }
    if (call.args[1] === 'split') return ok(JSON.stringify({ block_ids: ['block:2'] }))
    if (call.args[1] === 'focus' || call.args[1] === 'block') return ok()
    return fail(1)
  })
  const adapter = createRexPaneHostAdapter({
    env: { REX_BLOCK: 'block:1', PATH: '/bad;/good', REX_BIN_DIR: '' },
    exec,
    platform: 'linux',
    pathDelimiter: ';',
    fileExists: path => path === '/bad/rex' || path === '/good/rex',
  })
  assert.equal(adapter.matchesEnvironment(), true)
  const probe = await adapter.probe()
  assert.equal(probe?.anchorPaneId, 'block:1')
  assert.equal(probe?.version, 'rex 1.0.1')
  assert.deepEqual(probe?.capabilities, {
    supportsSizePercent: true,
    supportsSplitFromAnchor: true,
    supportsInPlaceReplace: false,
    supportsNoFocus: true,
  })
  assert.deepEqual(calls.filter(call => call.args[0] === 'version').map(call => call.file), ['/bad/rex', '/good/rex'])
  assert.ok(calls.every(call => call.args[0] !== '--version'))
  const handle = await adapter.split({
    anchorPaneId: 'block:1', direction: 'down', sizePercent: 45, cwd: '/work',
    title: 'Title\n\0', focus: false, argv: ['node', 'app.js'],
  })
  assert.deepEqual(handle, { host: 'rex', paneId: 'block:2' })
  assert.deepEqual(calls.find(call => call.args[1] === 'split')?.args, [
    '--autostart=false', 'split', '-b', 'block:1', '--split=below', '--ratio', '45', '-c', '/work',
    '--shell=none', '--label', 'Title', '--focus=false', '--json', '--', 'node', 'app.js',
  ])
  assert.equal(await adapter.isAlive(handle), true)
  await adapter.focus(handle)
  assert.deepEqual(calls.at(-1)?.args, ['--autostart=false', 'focus', 'block:2'])
  await adapter.close(handle)
  assert.deepEqual(calls.at(-1)?.args, ['--autostart=false', 'block', 'close', 'block:2'])
  assert.equal(calls.filter(call => call.args[0] === 'version').length, 2, 'resolvedBin caches version')
  for (const call of calls.filter(call => call.args[0] !== 'version')) {
    assert.equal(call.args[0], '--autostart=false')
  }

  const emptyLabel = scripted(call => {
    if (call.args[0] === 'version') return ok('rex 1.0.1\napi: revision 31\n')
    if (call.args[1] === 'split') return ok(JSON.stringify({ block_ids: ['block:2'] }))
    return ok()
  })
  const labelAdapter = createRexPaneHostAdapter({
    env: { REX_BLOCK: 'block:1', PATH: '/bin' },
    exec: emptyLabel.exec,
    platform: 'linux',
    fileExists: path => path === '/bin/rex',
  })
  await labelAdapter.split({ anchorPaneId: 'block:1', direction: 'right', title: ' \n', focus: true, argv: ['node', 'x'] })
  const labelArgs = emptyLabel.calls.find(call => call.args[1] === 'split')!.args
  assert.equal(labelArgs.includes('--label'), false)
  assert.ok(labelArgs.includes('--focus=true'))

  const preferred = scripted(call => {
    if (call.args[0] === 'version') return ok('rex 1.0.1\napi: revision 31\n')
    return ok(JSON.stringify({ blocks: [{ block_id: 'block:1' }] }))
  })
  const preferredAdapter = createRexPaneHostAdapter({
    env: { REX_BLOCK: 'block:1', REX_BIN_DIR: '/preferred', PATH: '/bin' },
    exec: preferred.exec,
    platform: 'linux',
    fileExists: path => path === '/preferred/rex' || path === '/bin/rex',
  })
  assert.ok(await preferredAdapter.probe())
  assert.ok(preferred.calls.every(call => call.file === '/preferred/rex'),
    'REX_BIN_DIR takes precedence over PATH')

  const invalid = createRexPaneHostAdapter({
    env: { REX_BLOCK: 'block:1', PATH: '/bin' },
    exec: scripted(call => call.args[0] === 'version'
      ? ok('rex 1.0.1\napi: revision 31\n')
      : ok(JSON.stringify({ block_ids: [] }))).exec,
    platform: 'linux',
    fileExists: path => path === '/bin/rex',
  })
  await expectHostError(invalid.split({
    anchorPaneId: 'block:1', direction: 'right', focus: true, argv: ['node', 'x'],
  }), 'rex', 'invalid-output')
})

test('rex never executes the forbidden GUI binary and skips a same-named directory', async t => {
  const guiCalls: string[] = []
  const guiSafe = createRexPaneHostAdapter({
    env: {
      REX_BLOCK: 'block:1',
      PATH: '/Applications/Rex.app/Contents/MacOS',
      REX_BIN_DIR: '/Applications/Rex.app/Contents/MacOS',
    },
    platform: 'darwin',
    fileExists: path => path === '/Applications/Rex.app/Contents/MacOS/rex'
      || path === '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex',
    exec: async (file, args) => {
      guiCalls.push(file)
      if (file === '/Applications/Rex.app/Contents/MacOS/rex') {
        throw new Error('GUI binary must never be executed')
      }
      if (args[0] === 'version') return ok('rex 1.0.1\napi: revision 31\n')
      return ok(JSON.stringify({ blocks: [{ block_id: 'block:1' }] }))
    },
  })
  assert.ok(await guiSafe.probe())
  assert.deepEqual(guiCalls.filter(file => file === '/Applications/Rex.app/Contents/MacOS/rex'), [])
  assert.ok(guiCalls.every(file => file.includes('/Helpers/Rex Server.rex/Contents/MacOS/rex')))

  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('rex-dir-')
  mkdirSync(join(root, 'rex'))
  let executed = false
  const directoryFiltered = createRexPaneHostAdapter({
    env: { REX_BLOCK: 'block:1', REX_BIN_DIR: root, PATH: '' },
    platform: 'linux',
    exec: async () => {
      executed = true
      return ok()
    },
  })
  assert.equal(await directoryFiltered.probe(), undefined)
  assert.equal(executed, false)
})

test('herdr-app maps HC_TERMINAL_ID, never passes --json and rejects error payloads', async () => {
  const env: NodeJS.ProcessEnv = { HC_TERMINAL_ID: 't1', TERM_PROGRAM: 'ghostty' }
  const lsPayload = JSON.stringify({
    spaces: [{ tabs: [{ terminals: [
      { terminal: 't1', pane: 'p1' },
      { terminal: 't2', pane: 'p2' },
    ] }] }],
  })
  const { exec, calls } = scripted(call => {
    if (call.args[0] === 'ls') return ok(lsPayload)
    if (call.args[0] === 'do' && call.args[1] === 'pane.split') {
      return ok(JSON.stringify({ pane: 'p2', terminal: 't2' }))
    }
    if (call.args[0] === 'do') return ok(JSON.stringify({ ok: true }))
    return fail(1)
  })
  const adapter = createHerdrAppPaneHostAdapter({ env, exec })
  assert.equal(adapter.matchesEnvironment(), true)
  assert.equal(createHerdrAppPaneHostAdapter({ env: { TERM_PROGRAM: 'ghostty' }, exec }).matchesEnvironment(), false)
  assert.deepEqual(await adapter.probe(), {
    host: 'herdr-app',
    tier: 'terminal',
    anchorPaneId: 'p1',
    auxId: 't1',
    capabilities: {
      supportsSizePercent: false,
      supportsSplitFromAnchor: true,
      supportsInPlaceReplace: false,
      supportsNoFocus: false,
    },
  })
  assert.deepEqual(calls[0]?.args, ['ls'])
  const handle = await adapter.split({
    anchorPaneId: 'p1', direction: 'down', focus: true, cwd: '/ignored', title: 'ignored', argv: ['node', 'app.js'],
  })
  assert.deepEqual(handle, { host: 'herdr-app', paneId: 'p2', auxId: 't2' })
  assert.deepEqual(JSON.parse(calls[1]!.args[2]!), { direction: 'down', pane: 'p1', argv: ['node', 'app.js'] })
  assert.equal(await adapter.isAlive(handle), true)
  await adapter.focus(handle)
  assert.deepEqual(calls.at(-1)?.args, ['do', 'pane.focus', '{"pane":"p2"}'])
  await adapter.close(handle)
  assert.deepEqual(calls.at(-1)?.args, ['do', 'pane.close', '{"pane":"p2"}'])

  const noTerminal = createHerdrAppPaneHostAdapter({
    env,
    exec: scripted(() => ok(JSON.stringify({ pane: 'p3' }))).exec,
  })
  assert.deepEqual(await noTerminal.split({
    anchorPaneId: 'p1', direction: 'right', focus: false, argv: ['node', 'x'],
  }), { host: 'herdr-app', paneId: 'p3' })

  const unavailable = createHerdrAppPaneHostAdapter({
    env,
    exec: scripted(() => fail(2, 'herdr-app: no Herdr window')).exec,
  })
  assert.equal(await unavailable.probe(), undefined)
  await expectHostError(unavailable.isAlive({ host: 'herdr-app', paneId: 'p2' }), 'herdr-app', 'command-failed')

  const rejected = createHerdrAppPaneHostAdapter({
    env,
    exec: scripted(() => fail(1, '', JSON.stringify({ error: 'no such pane' }))).exec,
  })
  await expectHostError(rejected.split({
    anchorPaneId: 'p1', direction: 'right', focus: true, argv: ['node', 'x'],
  }), 'herdr-app', 'command-failed')
  await expectHostError(rejected.focus({ host: 'herdr-app', paneId: 'p2' }), 'herdr-app', 'command-failed')

  const invalid = createHerdrAppPaneHostAdapter({
    env,
    exec: scripted(() => ok(JSON.stringify({ terminal: 't2' }))).exec,
  })
  await expectHostError(invalid.split({
    anchorPaneId: 'p1', direction: 'right', focus: true, argv: ['node', 'x'],
  }), 'herdr-app', 'invalid-output')
})

interface CommonCase {
  readonly id: PaneHostId
  readonly env: NodeJS.ProcessEnv
  readonly create: (deps: PaneAdapterDeps) => PaneHostAdapter
  readonly handle: PaneHandle
  readonly request: PaneSplitRequest
}

const COMMON_CASES: readonly CommonCase[] = [
  {
    id: 'tmux',
    env: { TMUX: 'x', TMUX_PANE: '%1', PATH: '/bin' },
    create: createTmuxPaneHostAdapter,
    handle: { host: 'tmux', paneId: '%2' },
    request: { anchorPaneId: '%1', direction: 'right', focus: true, argv: ['node', 'x'] },
  },
  {
    id: 'zellij',
    env: { ZELLIJ: '0', ZELLIJ_PANE_ID: '1', PATH: '/bin' },
    create: createZellijPaneHostAdapter,
    handle: { host: 'zellij', paneId: 'terminal_2' },
    request: { anchorPaneId: 'terminal_1', direction: 'right', focus: true, argv: ['node', 'x'] },
  },
  {
    id: 'wezterm',
    env: { WEZTERM_PANE: '1', WEZTERM_UNIX_SOCKET: '/sock', PATH: '/bin' },
    create: createWeztermPaneHostAdapter,
    handle: { host: 'wezterm', paneId: '2' },
    request: { anchorPaneId: '1', direction: 'right', focus: true, argv: ['node', 'x'] },
  },
  {
    id: 'tern',
    env: { TERM_PROGRAM: 'tern', TERN_PANE: '1', TERN_WINDOW_KEY: '', PATH: '/bin' },
    create: createTernPaneHostAdapter,
    handle: { host: 'tern', paneId: '2', auxId: '' },
    request: { anchorPaneId: '1', auxId: '', direction: 'right', focus: true, argv: ['node', 'x'] },
  },
  {
    id: 'rex',
    env: { REX_BLOCK: 'block:1', PATH: '/bin' },
    create: createRexPaneHostAdapter,
    handle: { host: 'rex', paneId: 'block:2' },
    request: { anchorPaneId: 'block:1', direction: 'right', focus: true, argv: ['node', 'x'] },
  },
  {
    id: 'herdr-app',
    env: { HC_TERMINAL_ID: 't1', PATH: '/bin' },
    create: createHerdrAppPaneHostAdapter,
    handle: { host: 'herdr-app', paneId: 'p2', auxId: 't2' },
    request: { anchorPaneId: 'p1', direction: 'right', focus: true, argv: ['node', 'x'] },
  },
]

const COMMON_DEPS = {
  platform: 'linux' as const,
  fileExists: (path: string): boolean => path === '/bin/wezterm' || path === '/bin/rex',
}

test('all adapters reject short argv, propagate cancellation and classify timeouts', async () => {
  for (const hostCase of COMMON_CASES) {
    const baseDeps: PaneAdapterDeps = {
      ...COMMON_DEPS,
      env: hostCase.env,
      exec: async () => ok(),
    }
    const adapter = hostCase.create(baseDeps)
    await expectHostError(
      adapter.split({ ...hostCase.request, argv: ['only-one'] }),
      hostCase.id,
      'invalid-request',
    )

    const cancelling = hostCase.create({
      ...baseDeps,
      exec: async () => { throw cancellationError('cancelled') },
    })
    for (const promise of [
      cancelling.probe(),
      cancelling.isAlive(hostCase.handle),
      cancelling.split(hostCase.request),
      cancelling.focus(hostCase.handle),
      cancelling.close(hostCase.handle),
    ]) {
      await assert.rejects(promise, error => isCancellation(error), `${hostCase.id} propagates cancellation`)
    }

    const aborted = new AbortController()
    aborted.abort()
    let execCalls = 0
    const neverRun = hostCase.create({
      ...baseDeps,
      exec: async () => {
        execCalls += 1
        throw cancellationError('should not be reached')
      },
    })
    for (const promise of [
      neverRun.probe(aborted.signal),
      neverRun.isAlive(hostCase.handle, aborted.signal),
      neverRun.split(hostCase.request, aborted.signal),
      neverRun.focus(hostCase.handle, aborted.signal),
      neverRun.close(hostCase.handle, aborted.signal),
    ]) {
      await assert.rejects(promise, error => isCancellation(error), `${hostCase.id} honors aborted signal`)
    }
    assert.equal(execCalls, 0, `${hostCase.id} never spawns after abort`)

    const timeoutAdapter = hostCase.create({
      ...baseDeps,
      exec: async (file, args) => {
        if ((hostCase.id === 'wezterm' && args[0] === '--version')) {
          return ok('wezterm 20261121-002403-ee6f3044\n')
        }
        if (hostCase.id === 'rex' && args[0] === 'version') {
          return ok('rex 1.0.1\napi: revision 31\n')
        }
        return timed()
      },
    })
    await expectHostError(timeoutAdapter.split(hostCase.request), hostCase.id, 'timeout')
  }
})

test('all adapters reject an isAlive command failure, timeout or unusable output instead of reporting a dead pane', async () => {
  const scenarios: readonly [string, PaneExecResult, PaneHostError['code']][] = [
    ['command failure', fail(1, 'host is busy'), 'command-failed'],
    ['timeout', timed(), 'timeout'],
    ['missing binary', { exitCode: null, stdout: '', stderr: '', timedOut: false, notFound: true }, 'command-failed'],
    ['invalid output', ok('not-json\n'), 'invalid-output'],
  ]
  for (const hostCase of COMMON_CASES) {
    for (const [label, listResult, code] of scenarios) {
      const adapter = hostCase.create({
        ...COMMON_DEPS,
        env: hostCase.env,
        exec: async (_file, args) => {
          if (hostCase.id === 'wezterm' && args[0] === '--version') {
            return ok('wezterm 20261121-002403-ee6f3044\n')
          }
          if (hostCase.id === 'rex' && args[0] === 'version') {
            return ok('rex 1.0.1\napi: revision 31\n')
          }
          return listResult
        },
      })
      await expectHostError(adapter.isAlive(hostCase.handle), hostCase.id, code)
      assert.notEqual(code, undefined, `${hostCase.id} ${label}: alive-check failure is not a death verdict`)
    }
  }
})
