/**
 * Real optional Host bundle lifecycle and the Host-only terminal/search boundaries.
 * Mounted Tool output and cwd projection are covered by host-to-tui-tools.
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  profileSelectsBundle,
  skippedInstallationReason,
  startOptionalBundleHost,
  type OptionalBundleId,
} from '../support/optional-bundle-fixture.ts'

const WORKTREE = '@deepseek-ai/dsh-experimental-tool-worktree' satisfies OptionalBundleId
const TERMINAL = '@deepseek-ai/dsh-experimental-terminal-bundle' satisfies OptionalBundleId
const SEARCH = '@deepseek-ai/dsh-experimental-session-search' satisfies OptionalBundleId

test('enabling and disabling the worktree bundle persists selection and changes the registry only after restart', { timeout: 180_000 }, async t => {
  const skip = skippedInstallationReason([WORKTREE])
  if (skip) t.skip(skip)
  const host = await startOptionalBundleHost({ after: t.onTestFinished }, { bundles: [] })
  assert.equal(host.hasTool('create_worktree'), false)
  assert.equal(profileSelectsBundle(host.profileDir, WORKTREE), false)
  const enabled = await host.pluginManager.setBundleEnabled(WORKTREE, true) as { changed: boolean; application: string; restartReason?: unknown }
  assert.equal(enabled.changed, true)
  assert.equal(enabled.application, 'restart-required')
  assert.notEqual(enabled.restartReason, undefined)
  assert.equal(profileSelectsBundle(host.profileDir, WORKTREE), true)
  assert.equal(host.hasTool('create_worktree'), false, 'the existing Host has not restarted')
  const restarted = await host.restart()
  assert.equal(restarted.hasTool('create_worktree'), true)

  const disabled = await restarted.pluginManager.setBundleEnabled(WORKTREE, false) as { application: string }
  assert.equal(disabled.application, 'restart-required')
  assert.equal(profileSelectsBundle(restarted.profileDir, WORKTREE), false)
  assert.equal(restarted.hasTool('create_worktree'), true, 'the existing Host still owns its registry')
  const off = await restarted.restart()
  assert.equal(off.hasTool('create_worktree'), false)
})

test('a Host without terminalController refuses a shell terminal and exposes no running session', { timeout: 180_000 }, async t => {
  const skip = skippedInstallationReason([TERMINAL])
  if (skip) t.skip(skip)
  const host = await startOptionalBundleHost({ after: t.onTestFinished }, { bundles: [TERMINAL] })
  const work = join(host.root, 'work')
  const agent = await host.createAgent(SessionId('terminal-no-backend'), { cwd: work })
  assert.equal(host.hasTool('terminal_open'), true)
  const opened = await execute(host, 'terminal_open', agent, { type: 'shell', name: 'main', cwd: work })
  assert.equal(opened.isError, true, resultText(opened))
  assert.match(resultText(opened), /no PTY backend registered for "shell"/u)
  const listed = await execute(host, 'terminal_list', agent, {})
  assert.notEqual(listed.isError, true, resultText(listed))
  assert.doesNotMatch(resultText(listed), /started terminal session|pid=\d+/u)
})

test('a cold Host rebuilds workspace-scoped session search from committed logs', { timeout: 180_000 }, async t => {
  const skip = skippedInstallationReason([SEARCH])
  if (skip) t.skip(skip)
  const host = await startOptionalBundleHost({ after: t.onTestFinished }, { bundles: [SEARCH] })
  const adapter = new MarkerAdapter()
  host.ctx.llm.registerAdapter(['marker'], adapter)
  const project = join(host.root, 'work')
  const outside = join(host.root, 'outside')
  mkdirSync(outside, { recursive: true })

  async function seed(id: string, cwd: string, marker: string): Promise<void> {
    const agent = await host.createAgent(SessionId(id), { provider: 'marker', model: 'marker-model', cwd })
    adapter.next = marker
    agent.followup(createUserMessage({ content: [{ type: 'text', text: `Please note ${marker} for later.` }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.ok(agent.session.snapshotEvents().some(event => event.type === 'assistant/message'), 'the seed turn committed its answer')
  }
  await seed('search-alpha', project, 'SHARED_SEARCH_NEEDLE')
  await seed('search-beta', project, 'SHARED_SEARCH_NEEDLE')
  await seed('search-private', outside, 'SHARED_SEARCH_NEEDLE')

  // The Host has not queried this index yet. Disposal/reboot creates the fresh
  // query owner; the positive hits prove persisted logs survived the restart.
  const restarted = await host.restart()
  const caller = await restarted.createAgent(SessionId('search-caller'), { provider: 'marker', model: 'marker-model', cwd: project })
  const result = await execute(restarted, 'session_search', caller, { query: 'SHARED_SEARCH_NEEDLE' })
  assert.notEqual(result.isError, true, resultText(result))
  assert.match(resultText(result), /search-alpha/u)
  assert.match(resultText(result), /search-beta/u)
  assert.doesNotMatch(resultText(result), /search-private/u, 'a matching log outside the workspace is not returned')
  const event = await execute(restarted, 'session_event_search', caller, {
    session_id: 'search-beta',
    query: 'SHARED_SEARCH_NEEDLE',
  })
  assert.notEqual(event.isError, true, resultText(event))
  assert.match(resultText(event), /SHARED_SEARCH_NEEDLE/u)
  assert.doesNotMatch(resultText(event), /search-private/u)
})

class MarkerAdapter extends LlmAdapter {
  next = 'MARKER'

  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.next }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.next } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

let callCounter = 0
function resultText(result: { content?: readonly { type?: string; text?: string }[] }): string {
  return (result.content ?? []).map(block => block.type === 'text' ? block.text ?? '' : '').join('')
}

function execute(
  host: { ctx: Context },
  name: string,
  agent: Agent,
  args: unknown,
): Promise<{ isError?: boolean; content?: readonly { type?: string; text?: string }[] }> {
  return executeModelToolFixture(host.ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId(`optional-bundle-host-${++callCounter}`),
    name,
    arguments: args,
    agent,
  }) as never
}
