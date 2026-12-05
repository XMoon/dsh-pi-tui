import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import {
  compactToolExpandedLines,
  compactToolPresentation,
  FOLDED_JSON_RESULT_TOOLS,
  foldedResultSummaryFor,
  formatAgentListSummary,
  presentCallPresentation,
  focusToolDisplay,
  interruptAgentCallPresentation,
  isCompactActionTool,
  listAgentsCallPresentation,
  sendMessageCallPresentation,
  summarizeAgentListResult,
  terminalSendCallPresentation,
  toolCardHeader,
} from '../../src/tui/transcript/tool-presentation.ts'
import type { CompactToolPresentation } from '../../src/tui/transcript/tool-presentation.ts'
import { CompactTextPreview } from '../../src/tui/components/transcript/compact-text-preview.ts'
import { TuiApp, transcriptContentWidth } from '../../src/tui-app.ts'
import { deliveredFilesCapabilityStub } from '../support/delivered-files.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const startedApps = new Set<TuiApp>()
afterEach(() => {
  for (const app of startedApps) {
    startedApps.delete(app)
    if (!app.isDisposed()) app.dispose()
  }
})

async function viewport(vt: VirtualTerminal): Promise<string> {
  await vt.waitForRender()
  return vt.getViewport().join('\n')
}

function actionMessage(
  name: string,
  args: Record<string, unknown>,
  result: string,
  status: 'ok' | 'error' | 'running' = 'ok',
  error?: { name: string; code: string },
) {
  return { kind: 'tool' as const, turn: 0, name, args: JSON.stringify(args), result, status, error }
}

test('action call presenters normalize standard and Team shapes', () => {
  assert.deepEqual(sendMessageCallPresentation(JSON.stringify({ agent_id: 'child-1', message: 'review' })), {
    target: 'child-1', message: 'review',
  })
  assert.deepEqual(sendMessageCallPresentation(JSON.stringify({ target: 'reviewer', message: 'inspect' })), {
    target: 'reviewer', message: 'inspect',
  })
  assert.deepEqual(interruptAgentCallPresentation(JSON.stringify({ agent_id: 'child-1' })), { target: 'child-1' })
  assert.deepEqual(interruptAgentCallPresentation(JSON.stringify({ target: 'reviewer' })), { target: 'reviewer' })
  assert.deepEqual(terminalSendCallPresentation(JSON.stringify({ sessionId: 'pty-3', text: 'make test' })), {
    sessionId: 'pty-3', text: 'make test',
  })
  // rc.2 renamed the target field to `agent`; it wins over historical names.
  assert.deepEqual(sendMessageCallPresentation(JSON.stringify({ agent: 'named-child', agent_id: 'old-id', target: 'team', message: 'hi' })), {
    target: 'named-child', message: 'hi',
  })
  assert.deepEqual(interruptAgentCallPresentation(JSON.stringify({ agent: 'named-child', agent_id: 'old-id' })), { target: 'named-child' })
  // rc.2 list_agents takes no arguments: there is no scope to present.
  assert.deepEqual(listAgentsCallPresentation('{}'), {})
  assert.deepEqual(listAgentsCallPresentation(''), {})
  // A persisted rc.1 scope stays readable for historical replay only.
  assert.deepEqual(listAgentsCallPresentation('{"scope":"descendants"}'), { scope: 'descendants' })

  assert.equal(sendMessageCallPresentation(JSON.stringify({ agent_id: 'child-1' })), undefined)
  assert.equal(interruptAgentCallPresentation(JSON.stringify({ target: '' })), undefined)
  assert.equal(terminalSendCallPresentation(JSON.stringify({ sessionId: 'pty-3' })), undefined)
  assert.equal(listAgentsCallPresentation('{"scope":"invalid"}'), undefined)
})

test('compact action presentations are payload-first and receipt-safe', () => {
  const standard = compactToolPresentation(
    'send_message',
    JSON.stringify({ agent_id: 'child-1', message: 'Review the CI failure.' }),
    'message delivered to agent child-1',
  )
  assert.deepEqual(standard, {
    title: 'Send message',
    summary: 'child-1',
    payload: 'Review the CI failure.',
  })
  const accepted = compactToolPresentation(
    'send_message',
    JSON.stringify({ target: 'reviewer', message: 'Inspect the card.' }),
    JSON.stringify({ messageId: 'm1', status: 'accepted' }),
  )
  assert.equal(accepted?.result, undefined)
  assert.equal(accepted?.payload, 'Inspect the card.')
  const queued = compactToolPresentation(
    'send_message',
    JSON.stringify({ target: 'reviewer', message: 'Wake the reviewer.' }),
    JSON.stringify({ messageId: 'm2', status: 'queued' }),
  )
  assert.equal(queued?.result, 'queued')

  const terminal = compactToolPresentation(
    'terminal_send',
    JSON.stringify({ sessionId: 'pty-3', text: 'make test' }),
    'viewport output\n[wait: stdin_read]\n[session: running]',
  )
  assert.deepEqual(terminal, {
    title: 'Terminal', summary: 'pty-3', payload: 'make test',
  })
  assert.equal(compactToolPresentation(
    'terminal_send',
    JSON.stringify({ sessionId: 'pty-3', text: 'make test', run_in_background: true }),
    'started background job job-1',
  )?.result, 'started background job job-1')
  const interrupt = compactToolPresentation(
    'interrupt_agent',
    JSON.stringify({ target: 'reviewer' }),
    'interrupt requested for agent reviewer',
  )
  assert.equal(interrupt?.result, undefined)
  // A team interrupt carries the previous runtime status as new information.
  assert.equal(compactToolPresentation(
    'interrupt_agent',
    JSON.stringify({ target: 'reviewer' }),
    JSON.stringify({ previousStatus: 'running' }),
  )?.result, 'was running')
  // Bare acknowledgement words are the same receipt class as JSON statuses.
  assert.equal(compactToolPresentation('send_message', JSON.stringify({ agent_id: 'c', message: 'x' }), 'ok')?.result, undefined)
  assert.equal(compactToolPresentation('send_message', JSON.stringify({ agent_id: 'c', message: 'x' }), 'accepted')?.result, undefined)
  assert.equal(compactToolPresentation('interrupt_agent', JSON.stringify({ agent_id: 'c' }), 'done')?.result, undefined)
  const failure = compactToolPresentation(
    'send_message',
    JSON.stringify({ agent_id: 'child-1', message: 'retry' }),
    'target is not a direct continuable child',
    { isError: true },
  )
  assert.equal(failure?.result, 'target is not a direct continuable child')
  assert.equal(compactToolPresentation('send_message', '{"agent_id":"child-1"}'), undefined)

  assert.deepEqual(toolCardHeader('send_message', JSON.stringify({ agent_id: 'child-1', message: 'review' })), {
    title: 'Send message', summary: 'child-1',
  })
  assert.deepEqual(toolCardHeader('terminal_send', JSON.stringify({ sessionId: 'pty-3', text: 'make' })), {
    title: 'Terminal', summary: 'pty-3',
  })
  // PTC mode alignment (plan §5.5): the outer run_code call renders as the
  // Code card family, never a generic Tool call row. The real alpha.2
  // schema requires code + description, and the summary prefers the
  // description.
  assert.deepEqual(toolCardHeader('run_code', JSON.stringify({ code: 'print(1)', description: 'Inspect project and run tests' })), {
    title: 'Code', summary: 'Inspect project and run tests',
  })
  assert.equal(focusToolDisplay({ name: 'send_message', args: JSON.stringify({ target: 'reviewer', message: 'Inspect the card.' }) }), 'Send message reviewer · Inspect the card.')
  assert.equal(focusToolDisplay({ name: 'terminal_send', args: JSON.stringify({ sessionId: 'pty-3', text: 'make test' }) }), 'Terminal pty-3 · make test')
  assert.equal(focusToolDisplay({ name: 'interrupt_agent', args: JSON.stringify({ agent_id: 'child-1' }) }), 'Interrupt agent child-1')
  assert.equal(focusToolDisplay({ name: 'list_agents', args: '{}' }), 'List agents')
})

test('schedule cards use the fixed no-registry fallback titles and identities', () => {
  // The Direct live definition's own `presentCall` still wins when the
  // registry holds it; these assertions cover the replay/Remote fallback
  // where no definition is available.
  assert.deepEqual(toolCardHeader('schedule_create', '{"title":"Morning report","prompt":"secret instruction"}'), {
    title: 'Create scheduled task', summary: 'Morning report',
  })
  // A create call without a title never leaks its prompt into the header.
  assert.deepEqual(toolCardHeader('schedule_create', '{"prompt":"secret instruction"}'), {
    title: 'Create scheduled task', summary: '',
  })
  assert.deepEqual(toolCardHeader('schedule_list', '{}'), { title: 'List scheduled tasks', summary: '' })
  assert.deepEqual(toolCardHeader('schedule_list', ''), { title: 'List scheduled tasks', summary: '' })
  assert.deepEqual(toolCardHeader('schedule_view', '{"id":"s1"}'), { title: 'View scheduled task', summary: 's1' })
  assert.deepEqual(toolCardHeader('schedule_edit', '{"id":"s1","action":"update"}'), { title: 'Edit scheduled task', summary: 's1' })
  assert.deepEqual(toolCardHeader('schedule_edit', '{"id":"s1","action":"delete"}'), { title: 'Delete scheduled task', summary: 's1' })
  // The historical rc5 names keep their own identities.
  assert.deepEqual(toolCardHeader('schedule_update', '{"id":"s1"}'), { title: 'Update reminder', summary: 's1' })
  assert.deepEqual(toolCardHeader('schedule_delete', '{"id":"s1"}'), { title: 'Delete reminder', summary: 's1' })
  // A mistyped identity leaves an empty summary, never a generic args/prompt dump.
  assert.deepEqual(toolCardHeader('schedule_edit', '{"id":7,"action":"update","prompt":"secret"}'), {
    title: 'Edit scheduled task', summary: '',
  })
  // Unparseable arguments are NOT an identity: the fixed title stays and the
  // summary is empty (the generic first-string derivation could surface the prompt).
  assert.deepEqual(toolCardHeader('schedule_create', 'not json'), { title: 'Create scheduled task', summary: '' })
  assert.deepEqual(toolCardHeader('schedule_create', '{"prompt":"secret'), { title: 'Create scheduled task', summary: '' })
  assert.deepEqual(toolCardHeader('schedule_list', 'not json'), { title: 'List scheduled tasks', summary: '' })
  assert.deepEqual(toolCardHeader('schedule_view', '{"id":'), { title: 'View scheduled task', summary: '' })
  // The compact Focus line uses the same fallback title.
  assert.equal(focusToolDisplay({ name: 'schedule_list', args: '{}' }), 'List scheduled tasks')
  assert.equal(focusToolDisplay({ name: 'schedule_edit', args: '{"id":"s1","action":"delete"}' }), 'Delete scheduled task s1')
  assert.equal(focusToolDisplay({ name: 'schedule_create', args: '{"title":"Morning report","prompt":"secret"}' }), 'Create scheduled task Morning report')
  assert.equal(focusToolDisplay({ name: 'schedule_create', args: 'not json' }), 'Create scheduled task')
  // An unknown third-party tool keeps the generic row.
  const unknown = toolCardHeader('totally_custom', '{"id":"s1"}')
  assert.equal(unknown.title, 'Tool call')
  assert.match(unknown.summary, /^totally_custom · s1$/u)
})

// ── PR3: the five rc.3 Team / wait tools carry fixed card identities and a
// bounded, schema-derived result preview, never a first-string or raw-JSON
// fallback. These are the exact official names; every other name stays generic.
test('team task and wait tools use fixed titles and safe call identities', () => {
  assert.deepEqual(toolCardHeader('team_task_create', JSON.stringify({ subject: 'Scout one file', description: 'SECRET description' })), {
    title: 'Create team task', summary: 'Scout one file',
  })
  // A malicious / reordered description is never the header, and a multiline
  // subject collapses to its first line.
  assert.deepEqual(toolCardHeader('team_task_create', JSON.stringify({ description: 'SECRET first field', subject: 'Real subject' })), {
    title: 'Create team task', summary: 'Real subject',
  })
  assert.deepEqual(toolCardHeader('team_task_create', JSON.stringify({ subject: 'Line one\nLine two', description: 'x' })), {
    title: 'Create team task', summary: 'Line one',
  })
  assert.deepEqual(toolCardHeader('team_task_create', JSON.stringify({ description: 'only a description' })), {
    title: 'Create team task', summary: '',
  })
  assert.deepEqual(toolCardHeader('team_task_create', 'not json'), { title: 'Create team task', summary: '' })
  assert.deepEqual(toolCardHeader('team_task_create', '{"subject":"unterminated'), { title: 'Create team task', summary: '' })

  assert.deepEqual(toolCardHeader('team_task_list', '{}'), { title: 'List team tasks', summary: '' })
  assert.deepEqual(toolCardHeader('team_task_list', ''), { title: 'List team tasks', summary: '' })
  assert.deepEqual(toolCardHeader('team_task_list', JSON.stringify({ status: 'pending', owner: 'scout', ready: true })), {
    title: 'List team tasks', summary: 'status pending · owner scout · ready yes',
  })
  assert.deepEqual(toolCardHeader('team_task_list', JSON.stringify({ unowned: true })), {
    title: 'List team tasks', summary: 'unowned yes',
  })
  assert.deepEqual(toolCardHeader('team_task_list', JSON.stringify({ status: 'in_progress', unowned: false })), {
    title: 'List team tasks', summary: 'status in_progress · unowned no',
  })
  // The official tool rejects owner + unowned together: show no guessed filter.
  assert.deepEqual(toolCardHeader('team_task_list', JSON.stringify({ owner: 'scout', unowned: false })), {
    title: 'List team tasks', summary: '',
  })
  // Exclusivity is key-presence based: an empty-string owner still counts as a
  // present owner key, so the officially-rejected pair shows no filter either.
  assert.deepEqual(toolCardHeader('team_task_list', JSON.stringify({ owner: '', unowned: true })), {
    title: 'List team tasks', summary: '',
  })
  // cursor/limit are execution parameters, never part of the identity.
  assert.deepEqual(toolCardHeader('team_task_list', JSON.stringify({ cursor: 10, limit: 5 })), {
    title: 'List team tasks', summary: '',
  })
  // An unknown status filter is not a verifiable fact; it is dropped, never shown raw.
  assert.deepEqual(toolCardHeader('team_task_list', JSON.stringify({ status: 'bogus' })), {
    title: 'List team tasks', summary: '',
  })
  assert.deepEqual(toolCardHeader('team_task_list', 'not json'), { title: 'List team tasks', summary: '' })

  assert.deepEqual(toolCardHeader('team_task_get', JSON.stringify({ task_id: 'task-1' })), {
    title: 'View team task', summary: 'task-1',
  })
  assert.deepEqual(toolCardHeader('team_task_get', JSON.stringify({ task_id: '' })), {
    title: 'View team task', summary: '',
  })
  assert.deepEqual(toolCardHeader('team_task_get', JSON.stringify({})), { title: 'View team task', summary: '' })

  assert.deepEqual(toolCardHeader('team_task_update', JSON.stringify({ task_id: 'task-1', expected_revision: 1, action: 'claim' })), {
    title: 'Update team task', summary: 'claim · task-1',
  })
  // subject/description/owner/expected_revision are request values, not identity.
  assert.deepEqual(
    toolCardHeader('team_task_update', JSON.stringify({ task_id: 'task-1', expected_revision: 3, action: 'edit', subject: 'SECRET', description: 'd', owner: 'scout' })),
    { title: 'Update team task', summary: 'edit · task-1' },
  )
  // An action outside the official enum falls back to the fixed title and no summary.
  assert.deepEqual(toolCardHeader('team_task_update', JSON.stringify({ task_id: 't', expected_revision: 1, action: 'bogus' })), {
    title: 'Update team task', summary: '',
  })
  assert.deepEqual(toolCardHeader('team_task_update', JSON.stringify({ expected_revision: 1, action: 'claim' })), {
    title: 'Update team task', summary: '',
  })

  assert.deepEqual(toolCardHeader('wait_agent', '{}'), { title: 'Wait for input', summary: '' })
  assert.deepEqual(toolCardHeader('wait_agent', ''), { title: 'Wait for input', summary: '' })
  assert.deepEqual(toolCardHeader('wait_agent', JSON.stringify({ timeout_ms: 30000 })), {
    title: 'Wait for input', summary: '30000 ms',
  })
  // 0 / string / fractional / out-of-range are not an explicit legal timeout.
  for (const timeoutMs of [0, '30000', 30000.5, 4000000, 9999]) {
    assert.deepEqual(toolCardHeader('wait_agent', JSON.stringify({ timeout_ms: timeoutMs })), {
      title: 'Wait for input', summary: '',
    })
  }

  // An unregistered lookalike keeps the generic Web row, never a prefix guess.
  const lookalike = toolCardHeader('team_task_assign', '{"id":"t"}')
  assert.equal(lookalike.title, 'Tool call')
  assert.match(lookalike.summary, /^team_task_assign · t$/u)

  // The compact Focus line reuses the same fixed identity.
  assert.equal(focusToolDisplay({ name: 'team_task_create', args: JSON.stringify({ subject: 'Scout one file', description: 'x' }) }), 'Create team task Scout one file')
  assert.equal(focusToolDisplay({ name: 'wait_agent', args: '{}' }), 'Wait for input')
  assert.equal(focusToolDisplay({ name: 'team_task_update', args: JSON.stringify({ task_id: 'task-1', expected_revision: 1, action: 'claim' }) }), 'Update team task claim · task-1')
})

/** A minimal legal official Team task value for the folded-result matrix. */
function teamTaskValue(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'task-1',
    revision: 1,
    subject: 'Scout one file',
    description: 'Read one file and report its content.',
    status: 'pending',
    blockedBy: [],
    writeScopes: [],
    ready: false,
    writeScopeWarnings: [],
    ...overrides,
  }
}

test('team task result snapshots fold to bounded facts and never infer an owner', () => {
  // The four official statuses with their ready/owner projection.
  assert.equal(foldedResultSummaryFor('team_task_create', JSON.stringify(teamTaskValue({ status: 'pending', ready: true }))), 'pending · ready · unowned · rev 1')
  assert.equal(foldedResultSummaryFor('team_task_get', JSON.stringify(teamTaskValue({ status: 'pending', ready: false }))), 'pending · unowned · rev 1')
  assert.equal(foldedResultSummaryFor('team_task_get', JSON.stringify(teamTaskValue({ status: 'in_progress', owner: 'scout', revision: 2 }))), 'in_progress · owner scout · rev 2')
  assert.equal(foldedResultSummaryFor('team_task_update', JSON.stringify(teamTaskValue({ status: 'completed', owner: 'lead', revision: 3 }))), 'completed · owner lead · rev 3')
  assert.equal(foldedResultSummaryFor('team_task_update', JSON.stringify(teamTaskValue({ status: 'deleted', owner: 'lead', revision: 4 }))), 'deleted · owner lead · rev 4')
  // ready only prints for a PENDING task; ready=false is not "blocked".
  assert.equal(foldedResultSummaryFor('team_task_get', JSON.stringify(teamTaskValue({ status: 'in_progress', ready: true }))), 'in_progress · unowned · rev 1')

  // Missing / mistyped identity fields and an unknown status yield NO note.
  assert.equal(foldedResultSummaryFor('team_task_create', JSON.stringify({ revision: 1, status: 'pending', ready: true })), undefined, 'missing id')
  assert.equal(foldedResultSummaryFor('team_task_create', JSON.stringify({ id: 't', revision: -1, status: 'pending', ready: true })), undefined, 'negative revision')
  assert.equal(foldedResultSummaryFor('team_task_create', JSON.stringify({ id: 't', revision: 1.5, status: 'pending', ready: true })), undefined, 'fractional revision')
  assert.equal(foldedResultSummaryFor('team_task_create', JSON.stringify({ id: 't', revision: 1, status: 'running', ready: true })), undefined, 'unknown status')
  assert.equal(foldedResultSummaryFor('team_task_create', JSON.stringify({ id: 't', revision: 1, status: 'pending' })), undefined, 'missing ready')
  assert.equal(foldedResultSummaryFor('team_task_create', JSON.stringify({ id: 't', revision: 1, status: 'pending', ready: true, owner: 7 })), undefined, 'non-string owner')
  // An error object (or a success shape carrying a code) is failure identity only.
  assert.equal(foldedResultSummaryFor('team_task_create', JSON.stringify({ code: 'TEAM_TASK_NOT_FOUND', message: 'gone' })), undefined, 'error code object')
  assert.equal(foldedResultSummaryFor('team_task_create', JSON.stringify({ code: 'CONFLICT', id: 't', revision: 1, status: 'pending', ready: true })), undefined, 'mixed error object')
  assert.equal(foldedResultSummaryFor('team_task_create', 'not json'), undefined, 'non-JSON result')

  // A legacy ownerName/ownerId is never promoted into the displayed owner.
  assert.equal(
    foldedResultSummaryFor('team_task_get', JSON.stringify(teamTaskValue({ status: 'pending', ready: false, ownerName: 'scout', ownerId: 'sess-1' }))),
    'pending · unowned · rev 1',
  )
})

test('team task list and wait results fold to bounded counts and input state', () => {
  const a = teamTaskValue({ id: 'task-a' })
  const b = teamTaskValue({ id: 'task-b', status: 'in_progress', owner: 'scout', revision: 2 })
  assert.equal(foldedResultSummaryFor('team_task_list', JSON.stringify({ tasks: [] })), 'no team tasks')
  assert.equal(foldedResultSummaryFor('team_task_list', JSON.stringify({ tasks: [a] })), '1 team task')
  assert.equal(foldedResultSummaryFor('team_task_list', JSON.stringify({ tasks: [a, b] })), '2 team tasks')
  assert.equal(foldedResultSummaryFor('team_task_list', JSON.stringify({ tasks: [a, b], nextCursor: 2 })), '2 team tasks · more')
  // No fabricated `N of total`: the official value carries no total.
  assert.ok(!foldedResultSummaryFor('team_task_list', JSON.stringify({ tasks: [a, b], nextCursor: 2 }))!.includes(' of '))
  // A malformed entry invalidates the WHOLE page (never a silent miscount).
  assert.equal(foldedResultSummaryFor('team_task_list', JSON.stringify({ tasks: [a, { id: 'task-c' }] })), undefined, 'pseudo task entry')
  assert.equal(foldedResultSummaryFor('team_task_list', JSON.stringify({ tasks: 'x' })), undefined, 'tasks not an array')
  assert.equal(foldedResultSummaryFor('team_task_list', JSON.stringify({ tasks: [], nextCursor: -1 })), undefined, 'negative cursor')
  assert.equal(foldedResultSummaryFor('team_task_list', JSON.stringify({ tasks: [], nextCursor: 1.5 })), undefined, 'fractional cursor')
  assert.equal(foldedResultSummaryFor('team_task_list', JSON.stringify({ tasks: [], nextCursor: '2' })), undefined, 'string cursor')

  assert.equal(foldedResultSummaryFor('wait_agent', JSON.stringify({ timedOut: false })), 'input pending')
  assert.equal(foldedResultSummaryFor('wait_agent', JSON.stringify({ timedOut: true })), 'timed out')
  for (const bad of ['null', '"false"', '1', '{"timedOut":null}', '{"timedOut":"false"}', '{"timedOut":0}', '{"code":"WAIT_INVALID_TIMEOUT"}', 'finished']) {
    assert.equal(foldedResultSummaryFor('wait_agent', bad), undefined, `wait_agent ${bad} is not an outcome`)
  }
  // The wait fold never claims an agent/task outcome.
  const waitSummaries = [foldedResultSummaryFor('wait_agent', '{"timedOut":false}'), foldedResultSummaryFor('wait_agent', '{"timedOut":true}')]
  for (const phrase of waitSummaries) {
    assert.ok(!/finished|completed|task ready|succeeded/iu.test(phrase ?? ''), `wait fold leaked an outcome: ${phrase}`)
  }
})

test('the five Team/wait tools are result-folded but never action-compacted', () => {
  for (const name of ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'wait_agent']) {
    assert.ok(FOLDED_JSON_RESULT_TOOLS.has(name), `${name} must be in the folded JSON-result family`)
    // The result snapshot tools must remain ordinary full tool results (their
    // compact lines would REPLACE the raw task fields); only folded previews.
    assert.equal(compactToolPresentation(name, '{}', ''), undefined, `${name} must not use the action compact fallback`)
    assert.equal(isCompactActionTool(name, '{}'), false)
    assert.equal(compactToolExpandedLines(name, '{}', ''), undefined)
  }
  // The shared-name subagent tools stay excluded from the name-keyed set.
  assert.equal(FOLDED_JSON_RESULT_TOOLS.has('send_message'), false)
  assert.equal(FOLDED_JSON_RESULT_TOOLS.has('interrupt_agent'), false)
})

test('list_agents summarizes structured and rendered historical snapshots', () => {
  const structured = summarizeAgentListResult(JSON.stringify([
    { kind: 'child', id: '1', label: 'a', status: 'running' },
    { kind: 'child', id: '2', label: 'b', status: 'idle' },
    { kind: 'child', id: '3', label: 'c', status: 'ready' },
  ]))!
  assert.equal(formatAgentListSummary(structured), '3 agents · 1 running · 1 idle · 1 ready')
  assert.equal(formatAgentListSummary(summarizeAgentListResult('[]')!), 'no subagents')
  assert.equal(formatAgentListSummary(summarizeAgentListResult(JSON.stringify([
    { kind: 'diagnostic', id: 'x', reason: 'unavailable' },
  ]))!), '1 entry · 1 diagnostic')
  assert.equal(formatAgentListSummary(summarizeAgentListResult('1 [running] — a\n2 [idle] — b\n3 [ready] — c')!), '3 agents · 1 running · 1 idle · 1 ready')
  // The REAL rc.2 render uses `[inactive]` for the root/non-running child; it
  // is a resumable agent, never a diagnostic. Keep the official text form
  // alongside the structured snapshot and the historical rc.1 text replay.
  const officialRc2Text = 'lead [inactive] — root agent\nreviewer [running] — Review the diff\n'
    + 'broken [corrupt] — corrupt row\nlegacy [unsupported] — unsupported row\ngone [unavailable] — unavailable row'
  assert.equal(formatAgentListSummary(summarizeAgentListResult(officialRc2Text)!),
    '5 entries · 1 running · 1 ready · 3 diagnostics')
  assert.equal(compactToolPresentation('list_agents', '{}', officialRc2Text)?.result,
    '5 entries · 1 running · 1 ready · 3 diagnostics')
  // Agent descriptions are untrusted text: a `[status]`-looking token INSIDE
  // the description must never override the authoritative field before the
  // separator. This is a valid official row, not damaged data.
  assert.equal(formatAgentListSummary(summarizeAgentListResult(
    'lead [inactive] — root agent\nreviewer [running] — Review the diff')!),
  '2 agents · 1 running · 1 ready')
  const pollutedDescriptions = 'lead [inactive] — Check the [running] state\n'
    + 'reviewer [running] — Mentions [inactive] in the brief\n'
    + 'broken [corrupt] — Description says [running] but the row is corrupt'
  assert.equal(formatAgentListSummary(summarizeAgentListResult(pollutedDescriptions)!),
    '3 entries · 1 running · 1 ready · 1 diagnostic')
  assert.equal(compactToolPresentation('list_agents', '{}', pollutedDescriptions)?.result,
    '3 entries · 1 running · 1 ready · 1 diagnostic')
  assert.equal(formatAgentListSummary(summarizeAgentListResult('(no subagents)')!), 'no subagents')
  assert.equal(formatAgentListSummary(summarizeAgentListResult('x [diagnostic: corrupt]')!), '1 entry · 1 diagnostic')
  // Descendants rows carry parent/depth position; the status regex must not
  // confuse them with diagnostics.
  assert.equal(formatAgentListSummary(summarizeAgentListResult('1 [running] parent=0 depth=1 — a\n2 [ready] parent=1 depth=1 — b')!), '2 agents · 1 running · 1 ready')
  // An unrecognized bracketed status is NOT silently dropped: it counts as a
  // diagnostic so `total` never undercounts a mixed snapshot.
  assert.equal(formatAgentListSummary(summarizeAgentListResult('1 [running] — a\n2 [unknown-state] — b')!), '2 entries · 1 running · 1 diagnostic')
  // Agent Teams member rows are kind-less with a wider status enum:
  // provisioning counts as running, inactive as ready, failed as diagnostic.
  const team = summarizeAgentListResult(JSON.stringify([
    { id: '1', role: 'teammate', status: 'running' },
    { id: '2', role: 'teammate', status: 'provisioning' },
    { id: '3', role: 'lead', status: 'inactive' },
    { id: '4', role: 'teammate', status: 'failed' },
  ]))!
  assert.equal(formatAgentListSummary(team), '4 entries · 2 running · 1 ready · 1 diagnostic')

  const list = compactToolPresentation('list_agents', '{}', '1 [running] — a\n2 [idle] — b\n3 [ready] — c')
  assert.equal(list?.title, 'List agents')
  assert.equal(list?.summary, undefined, 'a no-argument rc.2 call advertises no scope')
  assert.equal(list?.result, '3 agents · 1 running · 1 idle · 1 ready')

  // rc.2 returns the whole tree including the root `lead`; corrupt/unsupported/
  // unavailable rows are diagnostics, never idle/ready agents.
  const rc2 = summarizeAgentListResult(JSON.stringify([
    { name: 'lead', status: 'inactive' },
    { name: 'reviewer', status: 'running', description: 'reviews the diff' },
    { name: 'broken', status: 'corrupt' },
    { name: 'legacy', status: 'unsupported' },
    { name: 'gone', status: 'unavailable' },
  ]))!
  assert.equal(formatAgentListSummary(rc2), '5 entries · 1 running · 1 ready · 3 diagnostics')
  assert.deepEqual(compactToolExpandedLines('list_agents', '{}', '1 [running] — a\n2 [idle] — b'), [
    '1 [running] — a', '2 [idle] — b',
  ])
})

test('rc.2 agent targets and list rows render without legacy scope or terminal escapes', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([
    actionMessage('send_message', { agent: 'named-child', message: 'Review the diff.' }, JSON.stringify({ accepted: true })),
    actionMessage('interrupt_agent', { agent: 'named-child' }, JSON.stringify({ accepted: true })),
    actionMessage('list_agents', {}, JSON.stringify([
      { name: 'lead', status: 'inactive' },
      { name: 'reviewer', status: 'running', description: 'reviews' },
      { name: 'bad\u001b[31mname', status: 'corrupt', description: 'esc \u001b[2Jdesc' },
    ])),
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('Send message · named-child'), view)
  assert.ok(view.includes('Interrupt agent · named-child'), view)
  assert.ok(view.includes('List agents [ok]'), 'the rc.2 no-argument call carries no scope label')
  assert.equal(view.includes('List agents · children'), false, 'no legacy scope is presented as a capability')
  // The expanded card keeps the structured snapshot; the folded summary counts
  // the same rows without inventing agents from corrupt/unsupported entries.
  const rc2Rows = JSON.stringify([
    { name: 'lead', status: 'inactive' },
    { name: 'reviewer', status: 'running', description: 'reviews' },
    { name: 'bad', status: 'corrupt' },
  ])
  assert.equal(compactToolPresentation('list_agents', '{}', rc2Rows)?.result,
    '3 entries · 1 running · 1 ready · 1 diagnostic')
  // Untrusted rc.2 name/description text must never reach the terminal as a raw
  // control sequence; the structured snapshot JSON-escapes it instead.
  assert.equal(view.includes('\u001b[31mname'), false, 'raw SGR from a name is never painted')
  assert.equal(view.includes('\u001b[2Jdesc'), false, 'raw control sequence from a description is never painted')
  assert.ok(view.includes('\\u001b[31mname'), view)
})

test('CompactTextPreview is Unicode-safe, capped, and re-derived on resize', () => {
  const preview = new CompactTextPreview({
    text: '检查 👨‍💻 flow and 🧪 regression.\nsecond payload with more details',
    maxVisualRows: 2,
    indent: '  ',
  })
  const narrow = preview.render(12)
  assert.equal(narrow.length, 2)
  assert.ok(narrow.some(line => line.includes('…')), `overflow marker missing: ${narrow.join('|')}`)
  for (const line of narrow) assert.ok(visibleWidth(line) <= 12, JSON.stringify(line))
  const wide = preview.render(60)
  assert.ok(wide.some(line => line.includes('second payload')), `wide render lost later payload: ${wide.join('|')}`)
  for (const line of wide) assert.ok(visibleWidth(line) <= 60, JSON.stringify(line))
  assert.deepEqual(preview.render(12), narrow, 'narrow cache must remain deterministic after a wide render')
  // Visually empty wrapped rows (blank lines, or rows carrying only style
  // codes at tiny widths) never surface as blank preview rows in the
  // COMPACT mode…
  const styled = new CompactTextPreview({
    text: 'line one\n\nline three',
    maxVisualRows: 3,
    indent: '  ',
  })
  const rows = styled.render(60)
  assert.equal(rows.length, 2, `blank middle row must be dropped: ${rows.join('|')}`)
  assert.ok(rows[0]?.includes('line one'), rows.join('|'))
  assert.ok(rows[1]?.includes('line three'), rows.join('|'))
  // …while EXPANDED bodies opt into preserveBlankLines: paragraph breaks
  // in the original message must not be collapsed away.
  const preserved = new CompactTextPreview({
    text: 'line one\n\nline three',
    maxVisualRows: 3,
    indent: '  ',
    preserveBlankLines: true,
  })
  const kept = preserved.render(60)
  assert.equal(kept.length, 3, `blank paragraph row must survive: ${kept.join('|')}`)
  assert.equal(stripTerminalSequences(kept[1] ?? ''), '  ', 'the paragraph row must render as the bare indent')
})

test('present cards summarize declarations and hide successful receipts', () => {
  const args = JSON.stringify({ files: [
    { path: 'out/report.md', description: 'Final report' },
    { path: 'LICENSE' },
  ] })
  assert.deepEqual(presentCallPresentation(args), {
    files: [
      { path: 'out/report.md', description: 'Final report' },
      { path: 'LICENSE' },
    ],
  })
  assert.deepEqual(compactToolPresentation('present', args, 'Presented out/report.md\nPresented LICENSE'), {
    title: 'Present files', summary: '2 files',
  })
  assert.deepEqual(compactToolExpandedLines('present', args, 'Presented out/report.md\nPresented LICENSE'), [
    'out/report.md — Final report',
    'LICENSE',
  ])
  assert.equal(focusToolDisplay({ name: 'present', args }), 'Present files 2 files')

  const malformed = '{"files":[{"path":"out/report.md"}'
  assert.equal(presentCallPresentation(malformed), undefined)
  assert.deepEqual(compactToolPresentation('present', malformed), { title: 'Present files' })
  assert.deepEqual(compactToolExpandedLines('present', malformed), [])

  const failure = compactToolPresentation('present', args, 'Cannot present LICENSE: file not found', { isError: true })
  assert.equal(failure?.title, 'Present files')
  assert.equal(failure?.summary, '2 files')
  assert.equal(failure?.result, 'Cannot present LICENSE: file not found')
  assert.deepEqual(compactToolExpandedLines('present', args, 'Cannot present LICENSE: file not found', { isError: true }), [
    'out/report.md — Final report',
    'LICENSE',
    'Cannot present LICENSE: file not found',
  ])
})

test('assistant delivery tails cap folded files and expand with transcript details', async () => {
  const vt = new VirtualTerminal(90, 40)
  const app = new TuiApp(
    vt,
    { onSubmit: () => {}, onExit: () => {} },
    { workspaceRoot: '/workspace', deliveredFiles: deliveredFilesCapabilityStub },
  )
  app.start()
  startedApps.add(app)
  app.setTranscript([{
    kind: 'assistant',
    turn: 1,
    text: 'Completed the requested work.',
    deliverables: [
      { path: '/workspace/dist/one.js', description: 'first file' },
      { path: '/workspace/dist/two.js', description: 'second file' },
      { path: '/workspace/dist/three.js' },
      { path: '/workspace/dist/four.js' },
      { path: '/workspace/dist/five.js', description: 'fifth file' },
    ],
  }])
  const folded = await viewport(vt)
  assert.ok(folded.includes('Delivered files · 5'), folded)
  assert.ok(folded.includes('one.js'), folded)
  assert.ok(folded.includes('four.js'), folded)
  assert.ok(!folded.includes('five.js'), folded)
  assert.ok(folded.includes('+1 more'), folded)
  assert.ok(!folded.includes('Presented /workspace'), folded)
  for (const line of folded.split('\n')) assert.ok(visibleWidth(stripTerminalSequences(line)) <= 90, JSON.stringify(line))

  app.setTranscriptDetailExpanded(true)
  const expanded = await viewport(vt)
  assert.ok(expanded.includes('five.js'), expanded)
  assert.ok(expanded.includes('fifth file'), expanded)
  assert.ok(!expanded.includes('+1 more'), expanded)
  for (const line of expanded.split('\n')) assert.ok(visibleWidth(stripTerminalSequences(line)) <= 90, JSON.stringify(line))

  app.setTranscriptDetailExpanded(false)
  const collapsedAgain = await viewport(vt)
  assert.ok(!collapsedAgain.includes('five.js'), collapsedAgain)
  assert.ok(collapsedAgain.includes('+1 more'), collapsedAgain)
})

test('an extension renderer keeps ownership of present body while host appends delivery tail', async () => {
  const { RendererRegistry } = await import('../../src/extension/internal/renderer-registry.ts')
  const registry = new RendererRegistry()
  registry.registerToolRenderer({
    id: 'custom-present', toolName: 'present',
    render: () => ({ kind: 'text', spans: [{ text: 'CUSTOM PRESENT' }] }),
  }, 'plugin')
  registry.registerMessageRenderer({
    id: 'custom-assistant', kind: 'assistant',
    render: () => ({ kind: 'text', spans: [{ text: 'CUSTOM ASSISTANT' }] }),
  }, 'plugin')
  const vt = new VirtualTerminal(90, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    renderers: registry,
    deliveredFiles: deliveredFilesCapabilityStub,
  })
  app.start()
  startedApps.add(app)
  app.setTranscript([{
    kind: 'tool',
    turn: 1,
    name: 'present',
    args: JSON.stringify({ files: [{ path: 'out/report.md', description: 'report' }] }),
    result: 'Presented out/report.md',
    status: 'ok',
  }, {
    kind: 'assistant',
    turn: 1,
    text: 'done',
    deliverables: [{ path: 'out/report.md', description: 'report' }],
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('CUSTOM PRESENT'), view)
  assert.ok(view.includes('CUSTOM ASSISTANT'), view)
  assert.ok(view.includes('Delivered files · 1'), view)
  assert.ok(view.includes('report.md'), view)
  assert.ok(!view.includes('Present files'), view)
})

test('folded action cards show payloads and suppress successful receipts', async () => {
  const vt = new VirtualTerminal(100, 32)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setTranscript([
    actionMessage('send_message', { agent_id: 'child-1', message: 'Review the CI failure.\nCompare the transition fence.' }, 'message delivered to agent child-1'),
    actionMessage('terminal_send', { sessionId: 'pty-3', text: 'make test' }, 'viewport output\n[wait: stdin_read]'),
    actionMessage('interrupt_agent', { agent_id: 'child-1' }, 'interrupt requested for agent child-1'),
    actionMessage('list_agents', { scope: 'children' }, '1 [running] — a\n2 [idle] — b\n3 [ready] — c'),
    actionMessage('present', { files: [{ path: 'out/report.md', description: 'Final report' }, { path: 'LICENSE' }] }, 'Presented out/report.md\nPresented LICENSE'),
    actionMessage('send_message', { target: 'reviewer', message: 'Inspect the failed target.' }, JSON.stringify({ messageId: 'm1', status: 'accepted' })),
    actionMessage('send_message', { target: 'sleeper', message: 'Wake up.' }, JSON.stringify({ messageId: 'm2', status: 'queued' })),
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('Send message · child-1 [ok]'), view)
  assert.ok(view.includes('Review the CI failure.'), view)
  assert.ok(view.includes('Compare the transition fence.'), view)
  assert.ok(view.includes('Terminal · pty-3 [ok]'), view)
  assert.ok(view.includes('make test'), view)
  assert.ok(view.includes('Interrupt agent · child-1 [ok]'), view)
  assert.ok(view.includes('List agents · children [ok]'), view)
  assert.ok(view.includes('3 agents · 1 running · 1 idle · 1 ready'), view)
  assert.ok(view.includes('Present files · 2 files [ok]'), view)
  assert.ok(!view.includes('Presented out/report.md'), view)
  assert.ok(!view.includes('Final report'), view)
  assert.ok(view.includes('Inspect the failed target.'), view)
  assert.ok(view.includes('Wake up.'), view)
  // A team queued state is the one receipt that adds information: it keeps a
  // short folded row and never leaks the raw JSON.
  assert.ok(view.includes('queued'), view)
  assert.ok(!view.includes('message delivered to agent'), view)
  assert.ok(!view.includes('interrupt requested for agent'), view)
  assert.ok(!view.includes('viewport output'), view)
  assert.ok(!view.includes('"messageId"'), view)
})

test('expanded action cards keep payloads, historical snapshots, and terminal output', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([
    actionMessage('send_message', { agent_id: 'child-1', message: 'First instruction.\n\nSecond instruction.' }, 'message delivered to agent child-1'),
    actionMessage('terminal_send', { sessionId: 'pty-3', text: 'export FOO=1\nmake test' }, 'viewport output\n[wait: stdin_read]'),
    actionMessage('list_agents', { scope: 'children' }, '1 [running] — a\n2 [ready] — b'),
    actionMessage('present', { files: [{ path: 'out/report.md', description: 'Final report' }, { path: 'LICENSE' }] }, 'Presented out/report.md\nPresented LICENSE'),
  ])
  const view = await viewport(vt)
  const clean = view.split('\n').map(stripTerminalSequences)
  assert.ok(view.includes('First instruction.'), view)
  assert.ok(view.includes('Second instruction.'), view)
  // Expanded fidelity: the original blank paragraph line survives between
  // the two payload rows (row indices differ by two).
  const first = clean.findIndex(line => line.includes('First instruction.'))
  const second = clean.findIndex(line => line.includes('Second instruction.'))
  assert.ok(first >= 0 && second - first === 2, `blank paragraph row missing:\n${view}`)
  assert.ok(view.includes('export FOO=1'), view)
  assert.ok(view.includes('make test'), view)
  assert.ok(view.includes('viewport output'), view)
  assert.ok(view.includes('[wait: stdin_read]'), view)
  assert.ok(view.includes('1 [running] — a'), view)
  assert.ok(view.includes('2 [ready] — b'), view)
  assert.ok(view.includes('out/report.md — Final report'), view)
  assert.ok(view.includes('LICENSE'), view)
  assert.ok(!view.includes('Presented out/report.md'), view)
  assert.ok(!view.includes('message delivered to agent'), view)
})

test('terminal_send payload is added above a dedicated terminal result view', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({ card: 'terminal', title: 'make test' }),
      result: () => ({ card: 'terminal', output: 'terminal output', exitCode: 0 }),
    },
  })
  app.start()
  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([actionMessage(
    'terminal_send',
    { sessionId: 'pty-3', text: 'make test' },
    'rendered viewport',
  )])
  const view = await viewport(vt)
  assert.ok(view.includes('make test'), view)
  assert.ok(view.includes('terminal output'), view)
  assert.ok(view.includes('[exit 0]'), view)
})

test('action payload preview survives narrow-wide-narrow resize without stale truncation', async () => {
  const vt = new VirtualTerminal(24, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setTranscript([actionMessage(
    'send_message',
    { agent_id: 'child-1', message: 'alpha beta gamma delta epsilon\nsecond payload' },
    'message delivered to agent child-1',
  )])
  const narrow = await viewport(vt)
  assert.ok(!narrow.includes('second payload'), narrow)
  vt.resize(80, 24)
  const wide = await viewport(vt)
  assert.ok(wide.includes('second payload'), wide)
  assert.ok(visibleWidth(stripTerminalSequences(wide.split('\n').find(line => line.includes('second payload')) ?? '')) <= transcriptContentWidth(80), wide)
  vt.resize(24, 24)
  const narrowAgain = await viewport(vt)
  assert.ok(!narrowAgain.includes('second payload'), narrowAgain)
})

test('action errors remain visible in folded cards', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setTranscript([
    actionMessage(
      'interrupt_agent',
      { target: 'missing-child' },
      'target is not interruptible',
      'error',
      { name: 'SubagentError', code: 'NOT_INTERRUPTIBLE' },
  ),
  actionMessage(
    'present',
    { files: [{ path: 'missing.txt' }] },
    'file not found',
    'error',
    { name: 'PresentError', code: 'NOT_FOUND' },
  ),
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('Interrupt agent · missing-child [error]'), view)
  assert.ok(view.includes('SubagentError: NOT_INTERRUPTIBLE'), view)
  assert.ok(view.includes('target is not interruptible'), view)
  assert.ok(view.includes('Present files · 1 file [error]'), view)
  assert.ok(view.includes('PresentError: NOT_FOUND'), view)
  assert.ok(view.includes('file not found'), view)
})

test('folded CJK payloads stay width-safe on a tiny terminal', async () => {
  for (const columns of [8, 12]) {
    const vt = new VirtualTerminal(columns, 24)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
    app.start()
    startedApps.add(app)
    app.setTranscript([actionMessage(
      'send_message',
      { agent_id: 'child-1', message: '检查 CI 失败\n对比过渡 fence 行为' },
      'message delivered to agent child-1',
    )])
    const view = await viewport(vt)
    const clean = view.split('\n').map(stripTerminalSequences)
    assert.ok(clean.some(line => line.includes('检查')), `width ${columns}: ${view}`)
    for (const line of clean) {
      assert.ok(visibleWidth(line) <= columns, `width ${columns} row exceeds: ${JSON.stringify(line)}`)
    }
    // The process slot is released only by the final dispose: stop the
    // surface before the next width starts a new app.
    startedApps.delete(app)
    app.dispose()
  }
})

test('an extension tool renderer still wins over the host action fallback', async () => {
  const { RendererRegistry } = await import('../../src/extension/internal/renderer-registry.ts')
  const registry = new RendererRegistry()
  registry.registerToolRenderer({
    id: 'custom-send', toolName: 'send_message',
    render: () => ({ kind: 'text', spans: [{ text: 'CUSTOM SEND' }] }),
  }, 'plugin')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { renderers: registry })
  app.start()
  startedApps.add(app)
  app.setTranscript([actionMessage('send_message', { agent_id: 'child-1', message: 'x' }, 'receipt')])
  const view = await viewport(vt)
  assert.ok(view.includes('CUSTOM SEND'), view)
  assert.ok(!view.includes('Send message'), view)
})

test('regular Focus: an expanded root full-reveals the send_message payload, never the receipt', async () => {
  const { TranscriptFolder } = await import('../../src/transcript.ts')
  const folder = new TranscriptFolder()
  folder.apply(actionTurnEvents())
  const vt = new VirtualTerminal(80, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setDisplayPreset('focus')
  app.setTranscript(folder.messages(), folder.turnActivities())
  app.expandFocusTurn(1)
  const view = await viewport(vt)
  assert.ok(view.includes('Send message · child-1 [ok]'), view)
  assert.ok(view.includes('Review the CI failure.'), view)
  assert.ok(view.includes('Check the fence.'), view)
  assert.ok(!view.includes('message delivered to agent'), view)
})

test('fullscreen Focus: the secondary send_message card stays compact with its payload', async () => {
  const { TranscriptFolder } = await import('../../src/transcript.ts')
  const folder = new TranscriptFolder()
  folder.apply(actionTurnEvents())
  const vt = new VirtualTerminal(80, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setDisplayPreset('focus')
  app.setFullscreen(true)
  app.setTranscript(folder.messages(), folder.turnActivities())
  app.expandFocusTurn(1)
  app.expandAllWorkSpansForTest()
  const view = await viewport(vt)
  // The collapsed-slot one-liner (`Send message <target> · <first line>`) is
  // covered by the pure focusToolDisplay assertion; here the expanded root
  // renders the secondary card COMPACT: identity + two-row payload, no
  // receipt.
  assert.ok(view.includes('Send message · child-1 [ok]'), view)
  assert.ok(view.includes('Review the CI failure.'), view)
  assert.ok(view.includes('Check the fence.'), view)
  assert.ok(!view.includes('message delivered to agent'), view)
})

// A settled turn carrying one send_message call, driven through real events.
function actionTurnEvents(): SessionEvent[] {
  const time = Date.now() - 60_000
  return [
    { type: 'turn/start', seq: 0, time, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: time + 1,
      data: {
        id: MessageId('u1'), role: 'user',
        content: [{ type: 'text', text: 'ping the child' }],
        source: { kind: 'user' },
      },
    },
    {
      type: 'tool/call', seq: 2, time: time + 2,
      data: {
        turn: 1, step: 0, callId: ToolCallId('c1'), name: 'send_message',
        arguments: JSON.stringify({ agent_id: 'child-1', message: 'Review the CI failure.\nCheck the fence.' }),
      },
    },
    {
      type: 'tool/result', seq: 3, time: time + 5000,
      data: {
        turn: 1, step: 0,
        message: {
          id: MessageId('r1'), role: 'tool',
          toolCallId: ToolCallId('c1'),
          content: [{ type: 'text', text: 'message delivered to agent child-1' }],
          source: { kind: 'tool', callId: ToolCallId('c1') },
        },
      },
    },
    {
      type: 'assistant/message', seq: 4, time: time + 6000,
      data: {
        turn: 1, step: 1,
        message: {
          id: MessageId('a1'), role: 'assistant',
          content: [{ type: 'text', text: 'done.' }],
          source: { kind: 'model', provider: 'p', model: 'm' },
        },
      },
    },
    { type: 'turn/end', seq: 5, time: time + 7000, data: { turn: 1, reason: { kind: 'completed' } } },
  ] as SessionEvent[]
}

// Plan §17 guard: the pre-optimized tool families keep their established
// folded semantics — the action branch must never leak into them.
test('legacy optimized tool cards are untouched by the action fallback', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setTranscript([
    actionMessage('read', { path: 'src/index.ts' }, '<path>src/index.ts</path><type>text</type><content>1: line one\n2: line two</content>'),
    actionMessage('bash', { command: 'echo hi' }, 'hello from bash'),
    actionMessage('ask_user_question', { questions: [{ id: 'q', question: 'Go?' }] }, JSON.stringify({ answers: [{ id: 'q', selected: ['y'] }] })),
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('Read src/index.ts [ok]'), view)
  assert.ok(view.includes('— 2 lines'), view)
  assert.ok(view.includes('$ echo hi'), view)
  assert.ok(view.includes('Question Go? [ok]'), view)
  assert.ok(view.includes('— 1/1 answered'), view)
})

// Keep the imported model type checked as a public data-only contract.
const _compactModelTypeCheck: CompactToolPresentation | undefined = compactToolPresentation('send_message', '{}')
void _compactModelTypeCheck
