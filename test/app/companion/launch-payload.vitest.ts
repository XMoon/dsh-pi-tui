import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  buildCompanionClientArgv,
  COMPANION_LAUNCH_FLAG,
  COMPANION_PAYLOAD_VERSION,
  decodeCompanionLaunchPayload,
  encodeCompanionLaunchPayload,
  filterCompanionNodeExecArgv,
  MAX_COMPANION_PAYLOAD_BYTES,
  parseCompanionLaunchArgv,
  scrubCompanionEnvironment,
  type CompanionLaunchContext,
  type CompanionLaunchPayloadV1,
} from '../../../src/app/companion/launch-payload.ts'
import type { CompanionTargetSpec } from '../../../src/app/companion/open-router.ts'

const dshAnchor = '/opt/dsh/node_modules/@deepseek-ai/dsh/package.json'
const dshHome = '/home/dev/.dsh'

function payload(target: CompanionLaunchPayloadV1['target']): CompanionLaunchPayloadV1 {
  return {
    v: COMPANION_PAYLOAD_VERSION,
    dshAnchor,
    dshHome,
    profile: 'pi-tui',
    hostInstanceId: 'host-instance-1',
    target,
  }
}

const launch: CompanionLaunchContext = {
  dshAnchor,
  dshHome,
  profile: 'pi-tui',
  hostInstanceId: 'host-instance-1',
  nodeExecPath: '/usr/bin/node',
  nodeExecArgv: ['--no-warnings'],
  clientEntryPath: '/opt/dsh-pi-tui/dist/local-client.mjs',
}

function spec(payload: CompanionTargetSpec['payload'], targetKey = 'job:s1:j1'): CompanionTargetSpec {
  return {
    targetKey,
    panelId: 'job',
    slotClass: 'readonly-inspector',
    title: 'Job output',
    payload,
    openFullscreen: async () => {},
  }
}

test('terminal, job, subagent and side payloads round-trip through compact unpadded base64url JSON', () => {
  const terminal: CompanionLaunchPayloadV1 = payload({
    kind: 'terminal',
    sessionId: 'session-1',
    terminalId: 'terminal-1',
  })
  const encodedTerminal = encodeCompanionLaunchPayload(terminal)
  assert.match(encodedTerminal, /^[A-Za-z0-9_-]+$/u)
  assert.equal(encodedTerminal.includes('='), false)
  assert.deepEqual(decodeCompanionLaunchPayload(encodedTerminal), terminal)

  const job: CompanionLaunchPayloadV1 = payload({
    kind: 'job',
    sessionId: 'session-1',
    jobId: 'job-1',
    opening: { kind: 'bash', label: 'bash · build', status: 'running' },
    theme: 'light',
  })
  assert.deepEqual(decodeCompanionLaunchPayload(encodeCompanionLaunchPayload(job)), job)

  const argv = buildCompanionClientArgv(launch, spec({
    kind: 'job',
    sessionId: 'session-1',
    jobId: 'job-1',
    opening: { kind: 'bash', label: 'bash · build', status: 'running' },
    theme: 'dark',
  }))
  assert.ok(argv !== undefined)
  assert.deepEqual(argv.slice(0, 4), [launch.nodeExecPath, launch.nodeExecArgv[0], launch.clientEntryPath, COMPANION_LAUNCH_FLAG])
  assert.equal(argv.length, 5)
  const decoded = decodeCompanionLaunchPayload(argv[4]!)
  assert.deepEqual(decoded.target, {
    kind: 'job',
    sessionId: 'session-1',
    jobId: 'job-1',
    opening: { kind: 'bash', label: 'bash · build', status: 'running' },
    theme: 'dark',
  })

  const subagent: CompanionLaunchPayloadV1 = payload({
    kind: 'subagent',
    parentSessionId: 'session-1',
    childSessionId: 'child-1',
    mode: 'continuable',
    depth: 1,
    label: 'research',
    activity: 'running',
    theme: 'light',
  })
  assert.deepEqual(decodeCompanionLaunchPayload(encodeCompanionLaunchPayload(subagent)), subagent)

  const side: CompanionLaunchPayloadV1 = payload({
    kind: 'side',
    parentSessionId: 'session-1',
    sideSessionId: 'side-1',
    title: 'Side conversation',
    theme: 'dark',
  })
  assert.deepEqual(decodeCompanionLaunchPayload(encodeCompanionLaunchPayload(side)), side)
  const sideArgv = buildCompanionClientArgv(launch, spec({
    kind: 'side',
    parentSessionId: 'session-1',
    sideSessionId: 'side-1',
    title: 'Side conversation',
    theme: 'light',
  }, 'side:session-1'))
  assert.ok(sideArgv !== undefined)
  assert.deepEqual(decodeCompanionLaunchPayload(sideArgv[4]!).target, {
    kind: 'side',
    parentSessionId: 'session-1',
    sideSessionId: 'side-1',
    title: 'Side conversation',
    theme: 'light',
  })
})

test('buildCompanionClientArgv defaults unknown subagent mode and invalid depth and passes optional fields', () => {
  const argv = buildCompanionClientArgv(launch, spec({
    kind: 'subagent',
    parentSessionId: 'session-1',
    childSessionId: 'child-1',
    mode: 'unknown',
    depth: 0,
    label: '',
    activity: 'inactive',
    theme: 'light',
  }))
  assert.ok(argv !== undefined)
  const decoded = decodeCompanionLaunchPayload(argv[4]!)
  assert.deepEqual(decoded.target, {
    kind: 'subagent',
    parentSessionId: 'session-1',
    childSessionId: 'child-1',
    mode: 'one-shot',
    depth: 1,
    activity: 'inactive',
    theme: 'light',
  })
})

test('buildCompanionClientArgv omits an empty optional Side title instead of rejecting the launch', () => {
  const argv = buildCompanionClientArgv(launch, spec({
    kind: 'side',
    parentSessionId: 'session-1',
    sideSessionId: 'side-1',
    title: '',
    theme: 'dark',
  }, 'side:session-1:side-1'))
  assert.ok(argv !== undefined)
  assert.deepEqual(decodeCompanionLaunchPayload(argv[4]!).target, {
    kind: 'side',
    parentSessionId: 'session-1',
    sideSessionId: 'side-1',
    theme: 'dark',
  })
})

test('buildCompanionClientArgv rejects unsupported target kinds and oversized payloads', () => {
  assert.equal(buildCompanionClientArgv(launch, spec({
    kind: 'future',
  } as never)), undefined)
  assert.equal(buildCompanionClientArgv(launch, spec({
    kind: 'job',
    sessionId: 'session-1',
    jobId: 'job-1',
    opening: { kind: 'bash', label: 'x'.repeat(MAX_COMPANION_PAYLOAD_BYTES), status: 'running' },
  })), undefined)
})

test('plugin-panel launch payloads round-trip and build argv without an attach token', () => {
  const channelId = '0123456789abcdef0123456789abcdef'
  const pluginPanel: CompanionLaunchPayloadV1 = payload({
    kind: 'plugin-panel',
    channelId,
    panelId: 'ext:acme/release-notes',
    title: 'Release notes',
    slotClass: 'readonly-inspector',
    theme: 'light',
  })
  assert.deepEqual(decodeCompanionLaunchPayload(encodeCompanionLaunchPayload(pluginPanel)), pluginPanel)
  const argv = buildCompanionClientArgv(launch, spec({
    kind: 'plugin-panel',
    channelId,
    panelId: 'ext:acme/release-notes',
    title: 'Release notes',
    slotClass: 'interactive',
    theme: 'dark',
  }, 'plugin-panel:ext:acme/release-notes:default'))
  assert.ok(argv !== undefined)
  assert.deepEqual(decodeCompanionLaunchPayload(argv[4]!).target, {
    kind: 'plugin-panel',
    channelId,
    panelId: 'ext:acme/release-notes',
    title: 'Release notes',
    slotClass: 'interactive',
    theme: 'dark',
  })
  const minimal = payload({
    kind: 'plugin-panel',
    channelId,
    panelId: 'ext:acme/release-notes',
    title: 'Release notes',
    slotClass: 'readonly-inspector',
  })
  assert.deepEqual(decodeCompanionLaunchPayload(encodeCompanionLaunchPayload(minimal)), minimal)
})

test('plugin-panel launch payloads reject attach tokens, invalid ids and unknown fields', () => {
  const channelId = '0123456789abcdef0123456789abcdef'
  const valid = {
    kind: 'plugin-panel' as const,
    channelId,
    panelId: 'ext:acme/release-notes',
    title: 'Release notes',
    slotClass: 'readonly-inspector' as const,
  }
  const terminal = payload({ kind: 'terminal', sessionId: 's', terminalId: 't' })
  for (const bad of [
    { ...valid, attachToken: 'secret' },
    { ...valid, channelId: channelId.toUpperCase() },
    { ...valid, channelId: 'short' },
    { ...valid, channelId: `${channelId}0` },
    { ...valid, panelId: '' },
    { ...valid, title: '' },
    { ...valid, slotClass: 'modal' },
    { ...valid, theme: 'custom' },
    { ...valid, extra: true },
    { kind: 'plugin-panel', channelId, panelId: 'ext:acme/release-notes', title: 'Release notes' },
  ]) {
    const encoded = Buffer.from(JSON.stringify({ ...terminal, target: bad }), 'utf8').toString('base64url')
    assert.throws(() => decodeCompanionLaunchPayload(encoded))
  }
})

test('filterCompanionNodeExecArgv strips inspector/profiler flags with both equals and separate values', () => {
  assert.deepEqual(
    filterCompanionNodeExecArgv([
      '--inspect=9229',
      '--inspect-port',
      '9230',
      '--cpu-prof-dir',
      '/private/prof',
      '--heap-prof-dir=/private/heap',
      '--inspect-brk',
      '--trace-warnings',
      '--no-warnings',
    ]),
    ['--trace-warnings', '--no-warnings'],
  )
  assert.deepEqual(filterCompanionNodeExecArgv(['--cpu-prof', '--heap-prof', '--no-warnings']), ['--no-warnings'])
})

test('decode rejects invalid padding, non-canonical base64url, relative paths, unknown fields and unsupported targets', () => {
  const terminal = payload({ kind: 'terminal', sessionId: 's', terminalId: 't' })
  const encoded = encodeCompanionLaunchPayload(terminal)
  assert.throws(() => decodeCompanionLaunchPayload(`${encoded}=`), /invalid unpadded base64url/u)
  assert.throws(() => decodeCompanionLaunchPayload('***'), /invalid unpadded base64url/u)
  assert.throws(() => decodeCompanionLaunchPayload('AB'), /non-canonical/u)

  for (const bad of [
    { ...terminal, dshAnchor: 'relative/package.json' },
    { ...terminal, dshHome: 'relative/home' },
    { ...terminal, profile: '' },
    { ...terminal, profile: 'pi\0tui' },
    { ...terminal, v: 2 },
    { ...terminal, extra: true },
    { ...terminal, target: { kind: 'terminal', sessionId: 's', terminalId: 't', extra: true } },
    { ...terminal, target: { kind: 'terminal', sessionId: 's' } },
    { ...terminal, target: { kind: 'subagent', parentSessionId: 's', childSessionId: 'c', mode: 'one-shot' } },
    { ...terminal, target: { kind: 'subagent', parentSessionId: 's', childSessionId: 'c', mode: 'one-shot', depth: 0 } },
    { ...terminal, target: { kind: 'subagent', parentSessionId: 's', childSessionId: 'c', mode: 'one-shot', depth: 1.5 } },
    { ...terminal, target: { kind: 'subagent', parentSessionId: 's', childSessionId: 'c', mode: 'unknown', depth: 1 } },
    { ...terminal, target: { kind: 'subagent', parentSessionId: '', childSessionId: 'c', mode: 'one-shot', depth: 1 } },
    { ...terminal, target: { kind: 'subagent', parentSessionId: 's', childSessionId: 'c', mode: 'one-shot', depth: 1, activity: 'idle' } },
    { ...terminal, target: { kind: 'subagent', parentSessionId: 's', childSessionId: 'c', mode: 'one-shot', depth: 1, theme: 'custom' } },
    { ...terminal, target: { kind: 'subagent', parentSessionId: 's', childSessionId: 'c', mode: 'one-shot', depth: 1, label: '' } },
    { ...terminal, target: { kind: 'subagent', parentSessionId: 's', childSessionId: 'c', mode: 'one-shot', depth: 1, extra: true } },
    { ...terminal, target: { kind: 'side', parentSessionId: 's', sideSessionId: '' } },
    { ...terminal, target: { kind: 'side', parentSessionId: '', sideSessionId: 'x' } },
    { ...terminal, target: { kind: 'side', parentSessionId: 's', sideSessionId: 'x', title: '' } },
    { ...terminal, target: { kind: 'side', parentSessionId: 's', sideSessionId: 'x', theme: 'custom' } },
    { ...terminal, target: { kind: 'side', parentSessionId: 's', sideSessionId: 'x', prompt: 'forbidden' } },
    { ...terminal, target: { kind: 'side', parentSessionId: 's', sideSessionId: 'x', extra: true } },
    { ...terminal, target: { kind: 'future' } },
    { ...terminal, target: { kind: 'job', sessionId: 's', jobId: 'j', theme: 'custom' } },
    { ...terminal, target: { kind: 'job', sessionId: 's', jobId: 'j', opening: { kind: 'bash', label: 'x', status: 'running', extra: 1 } } },
  ]) {
    const encodedBad = Buffer.from(JSON.stringify(bad), 'utf8').toString('base64url')
    assert.throws(() => decodeCompanionLaunchPayload(encodedBad))
  }
})

test('the 16 KiB decoded payload ceiling is enforced on both encode and decode', () => {
  const oversized: CompanionLaunchPayloadV1 = payload({ kind: 'terminal', sessionId: 's', terminalId: 't' })
  const huge = { ...oversized, profile: 'p'.repeat(MAX_COMPANION_PAYLOAD_BYTES + 1) }
  assert.throws(() => encodeCompanionLaunchPayload(huge), /exceeds/u)
  const raw = Buffer.from(JSON.stringify({ ...oversized, profile: 'p'.repeat(MAX_COMPANION_PAYLOAD_BYTES) }), 'utf8')
  assert.ok(raw.byteLength > MAX_COMPANION_PAYLOAD_BYTES)
  assert.throws(() => decodeCompanionLaunchPayload(raw.toString('base64url')), /exceeds|invalid unpadded base64url/u)
})

test('parseCompanionLaunchArgv accepts both flag spellings in bare and full process argv and rejects malformed arguments', () => {
  assert.equal(parseCompanionLaunchArgv(['node', 'entry.mjs', '--other']), undefined)
  assert.equal(parseCompanionLaunchArgv(['--companion-v1', 'abc']), 'abc')
  assert.equal(parseCompanionLaunchArgv(['--companion-v1=abc']), 'abc')
  assert.equal(parseCompanionLaunchArgv(['/usr/bin/node', 'dist/local-client.mjs', '--companion-v1', 'abc']), 'abc')
  assert.equal(parseCompanionLaunchArgv(['node', 'entry.js', '--companion-v1=abc']), 'abc')

  assert.throws(() => parseCompanionLaunchArgv(['node', 'entry.js', '--companion-v1']), /payload value/u)
  assert.throws(() => parseCompanionLaunchArgv(['--companion-v1=']), /payload value/u)
  assert.throws(() => parseCompanionLaunchArgv(['--companion-v1', 'a', '--companion-v1', 'b']), /only once/u)
  assert.throws(() => parseCompanionLaunchArgv(['--companion-v1=a', '--companion-v1=b']), /only once/u)
  assert.throws(() => parseCompanionLaunchArgv(['node', 'entry.js', '--companion-v1', 'abc', 'extra']), /positional/u)
  assert.throws(() => parseCompanionLaunchArgv(['node', 'entry.js', 'extra', '--companion-v1', 'abc']), /positional/u)
})

test('scrubCompanionEnvironment strips inherited launcher/terminal prefixes and pins DSH_HOME', () => {
  const env: NodeJS.ProcessEnv = {
    PATH: '/bin',
    HOME: '/home/dev',
    SPLIT_PROCESS_PROFILE: 'pi-tui',
    SPLIT_PROCESS_DSH_ANCHOR: '/anchor',
    DSH_PI_TUI_RENDERER: 'tsp',
    DSH_PI_TUI_LOG_LEVEL: 'debug',
    OSC7577_TOKEN: 'secret',
    OSC7577_HANDOFF: 'secret2',
    DSH_HOME: '/old/home',
  }
  scrubCompanionEnvironment(env, dshHome)
  assert.deepEqual(env, {
    PATH: '/bin',
    HOME: '/home/dev',
    DSH_HOME: dshHome,
  })
})
