import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  MAX_HOST_USER_SHELL_MESSAGE_BYTES,
  MAX_HOST_USER_SHELL_SPILL_PATH_BYTES,
  PI_TUI_HOST_USER_SHELL_COMPLETE,
  PI_TUI_HOST_USER_SHELL_COMPLETE_WORKSPACE,
  PI_TUI_HOST_USER_SHELL_COMPLETE_WORKSPACE_ENDPOINT,
  PI_TUI_HOST_USER_SHELL_RUN,
  parseHostShellCompletionOutcome,
  parseHostUserShellRunOutcome,
} from '../../src/runtime/remote/pi-tui-host-user-shell-contract.ts'
import {
  PI_TUI_CLIENT_CONTRIBUTION,
  PI_TUI_HOST_CONTRIBUTION,
} from '../../src/runtime/remote/pi-tui-remote-contribution.ts'
import { MAX_HOST_USER_SHELL_STREAM_BYTES } from '../../src/runtime/host-user-shell-port.ts'

const settled = {
  kind: 'settled',
  result: {
    exit: { kind: 'exit', code: 7 },
    stdout: { text: 'out', truncated: false },
    stderr: { text: '', truncated: true, spillPath: '/host/tmp/spill' },
    sandboxDenied: false,
    aborted: false,
    timedOut: false,
  },
} as const

test('the registered shell methods are strict cancellable unary invocations', () => {
  const namespace = 'piTuiHostUserShell'
  for (const [descriptor, method, names] of [
    [PI_TUI_HOST_USER_SHELL_RUN, 'run', ['sessionId', 'expectedCwd', 'command', 'policy']],
    [PI_TUI_HOST_USER_SHELL_COMPLETE, 'complete', ['sessionId', 'request']],
    [PI_TUI_HOST_USER_SHELL_COMPLETE_WORKSPACE, 'completeWorkspace', ['workspaceId', 'request']],
  ] as const) {
    assert.equal(descriptor.id, `@xmoon76/dsh-pi-tui#${namespace}/${method}`)
    assert.equal(descriptor.namespace, namespace)
    assert.equal(descriptor.method, method)
    assert.equal(descriptor.mode, undefined)
    assert.equal(descriptor.uplink, undefined)
    assert.deepEqual(descriptor.cancellation, { parameter: 'signal' })
    assert.deepEqual(descriptor.parameters.map(parameter => parameter.name), names)
    assert.ok(descriptor.parameters.every(parameter => parameter.codec.mode === 'strict'))
    assert.equal(descriptor.result.mode, 'strict')
  }
  assert.equal(PI_TUI_HOST_USER_SHELL_COMPLETE_WORKSPACE.id, PI_TUI_HOST_USER_SHELL_COMPLETE_WORKSPACE_ENDPOINT)
})

test('the registered run result codec preserves NUL, Unicode and control delimiters in both output streams', () => {
  const stdout = '\0UTF8:é 中文\t\x1b[31mCONTROL\x1b[0m\r\n'
  const stderr = '\0STDERR:中文\t\x1b[2KEND\r\n'
  const outcome = {
    ...settled,
    result: {
      ...settled.result,
      stdout: { text: stdout, truncated: false },
      stderr: { text: stderr, truncated: false },
    },
  }
  const codec = PI_TUI_HOST_USER_SHELL_RUN.result
  assert.ok(codec.mode === 'strict')
  const parsed = codec.create().parse(outcome) as typeof outcome
  assert.deepEqual(parsed, outcome)
  assert.deepEqual(Buffer.from(parsed.result.stdout.text, 'utf8'), Buffer.from(stdout, 'utf8'))
  assert.deepEqual(Buffer.from(parsed.result.stderr.text, 'utf8'), Buffer.from(stderr, 'utf8'))
  assert.deepEqual(codec.decode?.(outcome), outcome)
  assert.deepEqual(codec.create().parse(settled), settled)
})

test('a refused outcome is the only way to prove nothing executed', () => {
  assert.deepEqual(parseHostUserShellRunOutcome({
    kind: 'refused', reason: 'policy-unavailable', message: 'nothing ran',
  }), { kind: 'refused', reason: 'policy-unavailable', message: 'nothing ran' })
  assert.throws(() => parseHostUserShellRunOutcome({ kind: 'refused', reason: 'other', message: 'x' }), /reason/)
})

test('a failed outcome keeps the sandbox-runner and infrastructure phases distinct', () => {
  assert.deepEqual(parseHostUserShellRunOutcome({
    kind: 'failed', phase: 'sandbox-runner', message: 'runner failed',
  }), { kind: 'failed', phase: 'sandbox-runner', message: 'runner failed' })
  assert.deepEqual(parseHostUserShellRunOutcome({
    kind: 'failed', phase: 'infrastructure', message: 'lost',
  }), { kind: 'failed', phase: 'infrastructure', message: 'lost' })
  assert.throws(() => parseHostUserShellRunOutcome({ kind: 'failed', phase: 'other', message: 'x' }), /phase/)
})

test('settled results reject extra/missing fields, invalid exits and non-boolean flags', () => {
  const withResult = (result: object): object => ({ kind: 'settled', result })
  assert.throws(() => parseHostUserShellRunOutcome(withResult({ ...settled.result, extra: true })), /unexpected field/)
  assert.throws(() => parseHostUserShellRunOutcome(withResult({ ...settled.result, sandboxDenied: 'no' })), /boolean/)
  assert.throws(() => parseHostUserShellRunOutcome(withResult({ ...settled.result, exit: { kind: 'exit', code: 1.5 } })), /exit code/)
  assert.throws(() => parseHostUserShellRunOutcome(withResult({ ...settled.result, exit: { kind: 'exit', code: 256 } })), /exit code/)
  assert.throws(() => parseHostUserShellRunOutcome(withResult({ ...settled.result, exit: { kind: 'signal', signal: 'SIG_NOPE' } })), /signal is invalid/)
  assert.throws(() => parseHostUserShellRunOutcome({ kind: 'settled' }), /missing field/)
})

test('stream text is bounded by the shared semantic tail bound and output shapes are strict', () => {
  const withResult = (result: object): object => ({ kind: 'settled', result })
  assert.throws(() => parseHostUserShellRunOutcome(withResult({
    ...settled.result,
    stdout: { text: '中'.repeat(Math.floor(MAX_HOST_USER_SHELL_STREAM_BYTES / 3) + 1), truncated: false },
  })), /exceeds 65536 bytes/)
  assert.throws(() => parseHostUserShellRunOutcome(withResult({
    ...settled.result,
    stdout: { text: 'x', truncated: false, extra: true },
  })), /unexpected field/)
  assert.throws(() => parseHostUserShellRunOutcome(withResult({
    ...settled.result,
    stdout: { text: 'x' },
  })), /missing field "truncated"/)
})

test('the combined stdout+stderr text is bounded across both streams', () => {
  assert.throws(() => parseHostUserShellRunOutcome({
    kind: 'settled',
    result: {
      ...settled.result,
      stdout: { text: 'a'.repeat(MAX_HOST_USER_SHELL_STREAM_BYTES), truncated: false },
      stderr: { text: 'b'.repeat(MAX_HOST_USER_SHELL_STREAM_BYTES), truncated: false },
    },
  }), /combined stdout\+stderr bound/)
})

test('the Host-local spill path is bounded and cannot smuggle NUL', () => {
  assert.throws(() => parseHostUserShellRunOutcome({
    kind: 'settled',
    result: {
      ...settled.result,
      stdout: { text: 'x', truncated: true, spillPath: '中'.repeat(Math.floor(MAX_HOST_USER_SHELL_SPILL_PATH_BYTES / 3) + 1) },
    },
  }), /spillPath: exceeds 4096 bytes/)
  assert.throws(() => parseHostUserShellRunOutcome({
    kind: 'settled',
    result: {
      ...settled.result,
      stdout: { text: 'x', truncated: true, spillPath: '/tmp/\0spill' },
    },
  }), /NUL/)
})

test('refusal and failure messages are bounded', () => {
  assert.throws(() => parseHostUserShellRunOutcome({
    kind: 'refused', reason: 'scope-unavailable', message: '中'.repeat(Math.floor(MAX_HOST_USER_SHELL_MESSAGE_BYTES / 3) + 1),
  }), /exceeds 2048 bytes/)
  assert.throws(() => parseHostUserShellRunOutcome({
    kind: 'failed', phase: 'infrastructure', message: 'x'.repeat(MAX_HOST_USER_SHELL_MESSAGE_BYTES + 1),
  }), /exceeds 2048 bytes/)
})

test('completion result parsing enforces item and byte bounds', () => {
  assert.deepEqual(parseHostShellCompletionOutcome({ kind: 'ok', candidates: ['git'] }), {
    kind: 'ok', candidates: ['git'],
  })
  assert.throws(() => parseHostShellCompletionOutcome({ kind: 'ok', candidates: Array.from({ length: 51 }, () => 'git') }), /50/)
  assert.throws(() => parseHostShellCompletionOutcome({ kind: 'ok', candidates: ['中'.repeat(1366)] }), /4 KiB/)
  assert.throws(() => parseHostShellCompletionOutcome({ kind: 'ok', candidates: ['git'], extra: true }), /unexpected/)
  assert.throws(() => parseHostShellCompletionOutcome({ kind: 'ok', candidates: Array.from({ length: 17 }, () => 'x'.repeat(4096)) }), /64 KiB/)
})

test('the workspace id codec refuses an empty id before it reaches the Host business layer', () => {
  const codec = PI_TUI_HOST_USER_SHELL_COMPLETE_WORKSPACE.parameters[0]!.codec
  assert.equal(codec.mode, 'strict')
  if (codec.mode !== 'strict') throw new Error('expected a strict workspace id codec')
  const parser = codec.create()
  assert.equal(parser.parse('workspace-1'), 'workspace-1')
  assert.throws(() => parser.parse(''), /non-empty Workspace id/)
  assert.throws(() => parser.parse(7), /must be a string/)
})

test('the completeWorkspace result codec is the same strict completion decoder', () => {
  const codec = PI_TUI_HOST_USER_SHELL_COMPLETE_WORKSPACE.result
  assert.equal(codec.mode, 'strict')
  if (codec.mode !== 'strict') throw new Error('expected a strict completion result codec')
  assert.deepEqual(codec.decode?.({ kind: 'unavailable', reason: 'no registry' }), {
    kind: 'unavailable', reason: 'no registry',
  })
  assert.throws(() => codec.decode?.({ kind: 'ok' }), /array|missing|result/u)
})

test('both contributions register every private endpoint exactly once and in parity', () => {
  const hostIds = PI_TUI_HOST_CONTRIBUTION.invocations.map(descriptor => descriptor.id)
  const clientIds = PI_TUI_CLIENT_CONTRIBUTION.descriptors.map(descriptor => descriptor.id)
  assert.equal(new Set(hostIds).size, hostIds.length, 'the Host contribution has no duplicate endpoint')
  assert.equal(new Set(clientIds).size, clientIds.length, 'the Client contribution has no duplicate endpoint')
  assert.deepEqual(clientIds, hostIds, 'the Host registers exactly the descriptors the Client mounts')
  for (const id of hostIds) {
    assert.ok(id.startsWith('@xmoon76/dsh-pi-tui#'), `${id} is owned by this package`)
  }
  assert.equal(hostIds.filter(id => id === PI_TUI_HOST_USER_SHELL_COMPLETE_WORKSPACE_ENDPOINT).length, 1)
})
