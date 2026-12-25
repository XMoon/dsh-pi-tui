/**
 * Remote CLI grammar: `remote <host-url>` options, Q3 `--continue` refusal,
 * credential-free URL argv validation, headless `remote logout`, and the
 * distinction between interactive launch prerequisites and headless logout.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/startup-remote
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  apply as applyStartup,
  TUI_DAEMON_STARTUP_SERVICE,
  TUI_STARTUP_SERVICE,
} from '../../src/startup.ts'

const REMOTE_URL = 'http://192.168.1.20:3081'
const REMOTE_CANONICAL = 'http://192.168.1.20:3081/'

function forceTty(t: TestContext, enabled: boolean): void {
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
  const stdoutDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  if (enabled) {
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, enumerable: true, value: true })
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, enumerable: true, value: true })
  }
  t.onTestFinished(() => {
    if (stdinDescriptor === undefined) delete (process.stdin as unknown as Record<string, unknown>).isTTY
    else Object.defineProperty(process.stdin, 'isTTY', stdinDescriptor)
    if (stdoutDescriptor === undefined) delete (process.stdout as unknown as Record<string, unknown>).isTTY
    else Object.defineProperty(process.stdout, 'isTTY', stdoutDescriptor)
  })
}

function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string) => { lines.push(String(chunk)); return true }) as typeof process.stderr.write
  return { lines, restore: () => { process.stderr.write = original } }
}

function mount(t: TestContext, args: string[]): { ctx: Context; exitCodes: number[] } {
  const exitCodes: number[] = []
  const ctx = new Context()
  ctx.provide('cmdlineArgs', { get: () => args } as never)
  ctx.provide('appExit', ((code: number) => { exitCodes.push(code) }) as never)
  ctx.provide('profileContext', ({ name: 'tui-custom' }) as never)
  t.onTestFinished(async () => { await ctx.fiber.dispose() })
  applyStartup(ctx)
  return { ctx, exitCodes }
}

function startup(ctx: Context): Record<string, unknown> | undefined {
  return ctx.get(TUI_DAEMON_STARTUP_SERVICE) as Record<string, unknown> | undefined
}

function withBackend<T>(value: string | undefined, fn: () => T): T {
  const had = 'DSH_PI_TUI_BACKEND' in process.env
  const previous = process.env.DSH_PI_TUI_BACKEND
  if (value === undefined) delete process.env.DSH_PI_TUI_BACKEND
  else process.env.DSH_PI_TUI_BACKEND = value
  try {
    return fn()
  } finally {
    if (had) process.env.DSH_PI_TUI_BACKEND = previous
    else delete process.env.DSH_PI_TUI_BACKEND
  }
}

test('remote host launch publishes the canonical baseUrl and merges root/remote session and preset options', t => {
  forceTty(t, true)
  const cases: Array<{ args: string[]; baseUrl: string; sessionLaunch?: unknown; presetId?: string; relogin?: boolean }> = [
    {
      args: ['remote', REMOTE_URL, '--session', 'mysql', '--preset', 'minimal'],
      baseUrl: REMOTE_CANONICAL,
      sessionLaunch: { kind: 'lookup', query: 'mysql' },
      presetId: 'minimal',
    },
    {
      args: ['--session', 'mysql', 'remote', REMOTE_URL, '--preset', 'minimal'],
      baseUrl: REMOTE_CANONICAL,
      sessionLaunch: { kind: 'lookup', query: 'mysql' },
      presetId: 'minimal',
    },
    {
      args: ['remote', 'https://proxy.example/ui', '--relogin'],
      baseUrl: 'https://proxy.example/ui/',
      relogin: true,
    },
    {
      args: ['remote', REMOTE_URL, '--session'],
      baseUrl: REMOTE_CANONICAL,
      sessionLaunch: { kind: 'browse', query: '' },
    },
    {
      args: ['--session', '--preset', 'saved', 'remote', REMOTE_URL],
      baseUrl: REMOTE_CANONICAL,
      sessionLaunch: { kind: 'browse', query: '' },
      presetId: 'saved',
    },
  ]
  for (const entry of cases) {
    withBackend(undefined, () => {
      const { ctx, exitCodes } = mount(t, entry.args)
      const service = startup(ctx)
      assert.equal(service?.kind, 'remote-client', entry.args.join(' '))
      assert.equal(service?.baseUrl, entry.baseUrl, entry.args.join(' '))
      assert.deepEqual(service?.sessionLaunch, entry.sessionLaunch, entry.args.join(' '))
      assert.equal(service?.presetId, entry.presetId, entry.args.join(' '))
      assert.equal(service?.relogin, entry.relogin, entry.args.join(' '))
      assert.deepEqual(exitCodes, [], entry.args.join(' '))
      assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined)
    })
  }
})

test('remote -c/--continue exits 2 with the no-local-workspace explanation and publishes nothing', t => {
  forceTty(t, true)
  for (const args of [
    ['remote', REMOTE_URL, '-c'],
    ['remote', REMOTE_URL, '--continue'],
    ['-c', 'remote', REMOTE_URL],
    ['remote', '--continue', REMOTE_URL],
  ]) {
    const captured = captureStderr()
    try {
      const { ctx, exitCodes } = mount(t, args)
      assert.equal(startup(ctx), undefined, args.join(' '))
      assert.deepEqual(exitCodes, [2], args.join(' '))
      assert.match(captured.lines.join(''), /no local workspace mapping|not supported with remote/u)
    } finally {
      captured.restore()
    }
  }
})

test('a remote host URL with query, fragment or credentials exits 2 without echoing the token', t => {
  forceTty(t, true)
  for (const host of [
    'http://192.168.1.20:3081/?token=super-secret',
    'http://192.168.1.20:3081/#fragment',
    'http://user:super-secret@192.168.1.20:3081/',
    'not-a-url',
  ]) {
    for (const subcommand of [['remote', host], ['remote', 'logout', host]]) {
      const captured = captureStderr()
      try {
        const { ctx, exitCodes } = mount(t, subcommand)
        assert.equal(startup(ctx), undefined, subcommand.join(' '))
        assert.deepEqual(exitCodes, [2], subcommand.join(' '))
        assert.equal(captured.lines.join('').includes('super-secret'), false, 'no credential argument is echoed')
      } finally {
        captured.restore()
      }
    }
  }
})

test('remote with no argument or an unknown subcommand exits 2 and lists logout plus host usage', t => {
  forceTty(t, true)
  for (const args of [['remote'], ['remote', 'statu'], ['remote', 'destroy']]) {
    const captured = captureStderr()
    try {
      const { ctx, exitCodes } = mount(t, args)
      assert.equal(startup(ctx), undefined, args.join(' '))
      assert.deepEqual(exitCodes, [2], args.join(' '))
      const text = captured.lines.join('')
      assert.match(text, /logout/u)
      assert.match(text, /status/u)
      assert.match(text, /link/u)
      assert.match(text, /<host-url>|http\(s\)/u)
    } finally {
      captured.restore()
    }
  }
})

test('headless remote logout works without a TTY and rejects session/preset/relogin flags with exit 2', t => {
  // No TTY is forced: the management verb must skip the interactive check.
  withBackend(undefined, () => {
    const { ctx, exitCodes } = mount(t, ['remote', 'logout', REMOTE_URL])
    const service = startup(ctx)
    assert.equal(service?.kind, 'remote-logout')
    assert.equal(service?.baseUrl, REMOTE_CANONICAL)
    assert.deepEqual(exitCodes, [])
  })
  for (const args of [
    ['remote', 'logout', REMOTE_URL, '--session', 'x'],
    ['--session', 'x', 'remote', 'logout', REMOTE_URL],
    ['remote', 'logout', REMOTE_URL, '--preset', 'minimal'],
    ['--preset', 'minimal', 'remote', 'logout', REMOTE_URL],
    ['remote', '--relogin', 'logout', REMOTE_URL],
    ['--relogin', 'remote', 'logout', REMOTE_URL],
    ['remote', 'logout', REMOTE_URL, '--relogin'],
    ['-c', 'remote', 'logout', REMOTE_URL],
    ['remote', 'logout', REMOTE_URL, '--continue'],
  ]) {
    const captured = captureStderr()
    try {
      const { ctx, exitCodes } = mount(t, args)
      assert.equal(startup(ctx), undefined, args.join(' '))
      assert.deepEqual(exitCodes, [2], args.join(' '))
    } finally {
      captured.restore()
    }
  }
})

test('only remote <host-url> enforces the interactive TTY/backend decision; logout ignores it', t => {
  const captured = captureStderr()
  try {
    withBackend(undefined, () => {
      // The test process is not a TTY here.
      const { ctx, exitCodes } = mount(t, ['remote', REMOTE_URL])
      assert.equal(startup(ctx), undefined)
      assert.deepEqual(exitCodes, [1])
      assert.match(captured.lines.join(''), /no-interactive-tty/u)
    })
    withBackend('direct', () => {
      forceTty(t, true)
      const { ctx, exitCodes } = mount(t, ['remote', REMOTE_URL])
      assert.equal(startup(ctx), undefined)
      assert.deepEqual(exitCodes, [1])
      assert.match(captured.lines.join(''), /retired|direct/u)
    })
    withBackend('direct', () => {
      const { ctx, exitCodes } = mount(t, ['remote', 'logout', REMOTE_URL])
      assert.equal(startup(ctx)?.kind, 'remote-logout')
      assert.deepEqual(exitCodes, [])
    })
  } finally {
    captured.restore()
  }
})

test('headless remote status and link skip the TTY check and publish one remote-control intent each', t => {
  // No TTY is forced: the headless verbs must not require an interactive terminal.
  for (const verb of ['status', 'link'] as const) {
    withBackend(undefined, () => {
      const { ctx, exitCodes } = mount(t, ['remote', verb])
      const service = startup(ctx)
      assert.equal(service?.kind, 'remote-control', verb)
      assert.deepEqual(service?.control, { verb }, verb)
      assert.deepEqual(exitCodes, [], verb)
      assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined, verb)
    })
    // The headless verbs never run the interactive backend/TTY decision.
    withBackend('direct', () => {
      const { ctx, exitCodes } = mount(t, ['remote', verb])
      assert.equal(startup(ctx)?.kind, 'remote-control', verb)
      assert.deepEqual(exitCodes, [], verb)
    })
  }
})

test('headless remote status and link reject parent/root session flags with exit 2', t => {
  for (const verb of ['status', 'link'] as const) {
    for (const args of [
      ['remote', verb, '--session', 'x'],
      ['--session', 'x', 'remote', verb],
      ['remote', verb, '--preset', 'minimal'],
      ['--preset', 'minimal', 'remote', verb],
      ['remote', '--relogin', verb],
      ['--relogin', 'remote', verb],
      ['remote', verb, '--relogin'],
      ['-c', 'remote', verb],
      ['remote', verb, '--continue'],
    ]) {
      const captured = captureStderr()
      try {
        const { ctx, exitCodes } = mount(t, args)
        assert.equal(startup(ctx), undefined, args.join(' '))
        assert.deepEqual(exitCodes, [2], args.join(' '))
      } finally {
        captured.restore()
      }
    }
  }
})

test('remote help exits 0 without publishing a service and logout/status/link help is available', t => {
  for (const args of [
    ['remote', '--help'],
    ['remote', 'logout', '--help'],
    ['remote', 'status', '--help'],
    ['remote', 'link', '--help'],
  ]) {
    const captured = captureStderr()
    try {
      const { ctx, exitCodes } = mount(t, args)
      assert.equal(startup(ctx), undefined)
      assert.deepEqual(exitCodes, [0])
    } finally {
      captured.restore()
    }
  }
})
