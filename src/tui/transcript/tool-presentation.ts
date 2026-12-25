/**
 * Web-parity tool-card presentation for the TUI. The card header is the same
 * row model the Web derives in @deepseek-ai/dsh-client-ui-tool's tool-call
 * model (design titles per tool variant, SUMMARY_KEYS summaries, workspace-
 * relative paths), and the card body follows the tool-owned render intents
 * (presentCall/presentResult) exactly as the host apiproxy invokes them, so
 * a TUI card renders from the same source as a Web card. All pure: the
 * real tool registry is injected by the runner through toolPresenterFrom.
 *
 * TS8-D moved this backend-neutral presentation module out of the retired
 * root `src/present.ts` into the TS6 transcript core; it carries no PiTui,
 * Tern or TuiApp mechanics.
 * @module @xmoon76/dsh-pi-tui/tui/transcript/tool-presentation
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {
  FileDiff, FileLocation, ToolCallView, ToolResult, ToolResultView, WebFetchResultView, WebSearchResultView,
} from '@deepseek-ai/dsh-tools'
import { finalizedBlockFallbackText } from '../../domain/transcript/content-blocks.ts'
import { fileAttachmentSummary } from '../../domain/media/file-summary.ts'
import { type IconSemantic } from '../../domain/display/icons.ts'
import { CHART_TOOL_NAME, PRESENT_VISUAL_TOOL_NAME, SVG_TOOL_NAME } from '../../domain/visual/tools.ts'
import { PTC_PROGRAM_TOOL_NAMES } from '../../domain/transcript/types.ts'

import type { JsonValue } from '../../domain/transcript/types.ts'

/**
 * A JSON-serializable value (the tool-private presentation payload shape).
 * DSH 0.1.2-alpha.2 moved `JsonValue` from `@deepseek-ai/dsh-session` to
 * `@deepseek-ai/dsh-util-values`; the TUI keeps a local type-only copy so
 * the presentation surface needs no new peer dependency. TS7 moved the
 * canonical owner to `domain/transcript/types.ts` (the tool-carrier owner);
 * this module re-exports it for compatibility.
 */
export type { JsonValue }

/** Figma row titles per variant (design literals, not translatable copy). */
const VARIANT_TITLES = {
  search: 'Search',
  read: 'Read',
  bash: 'Bash',
  write: 'Write',
  edit: 'Edit',
  code: 'Code',
  others: 'Tool call',
} as const

/** One row variant in the Web's vocabulary. */
export type ToolVariant = keyof typeof VARIANT_TITLES

/**
 * Known tool name -> variant (the Web's TOOL_VARIANTS; cordis_define is
 * deliberately absent there too - a keyed toolview replaces the generic row).
 */
const TOOL_VARIANTS: Record<string, ToolVariant> = {
  bash: 'bash',
  pwsh: 'bash',
  read: 'read',
  web_fetch: 'read',
  web_search: 'search',
  grep: 'search',
  glob: 'search',
  write: 'write',
  edit: 'edit',
  apply_patch: 'edit',
  read_image: 'read',
  document_render: 'read',
  document_convert: 'others',
  document_recalculate: 'others',
  ...Object.fromEntries(PTC_PROGRAM_TOOL_NAMES.map(name => [name, 'code' as const])),
  // The model-facing skill loader is a read-class tool (its presentCall
  // reports kind: 'read'); the static fallback must agree so a replay
  // without the live registry renders the same row family (plan §7.3).
  skill: 'read',
  cordis_package_inspect: 'read',
  cordis_runtime_inspect: 'read',
  cordis_run: 'others',
  cordis_stop: 'others',
  cordis_undefine: 'others',
  job_output: 'read',
  job_list: 'read',
  job_kill: 'others',
  list_subagent_models: 'read',
  cordis_inspect: 'read',
}

/** Tool-owned titles that refine a generic row variant without replacing it. */
const TOOL_TITLES: Record<string, string> = {
  cordis_package_inspect: 'Inspect',
  cordis_runtime_inspect: 'Inspect',
  cordis_run: 'Run Cordis Plugin',
  cordis_stop: 'Stop Cordis Plugin',
  cordis_undefine: 'Remove Cordis Plugin',
  pwsh: 'Pwsh',
  // The skill loader's human title (its presentCall says `Load skill
  // <name>`; the fallback must say the same — plan §7.3/§9.2).
  skill: 'Load skill',
  // The resident visual tools: the header names the shape, the title
  // argument is the row's summary (never the chart kind or the raw JSON).
  // `present_visual` names the explicit publication intent; its summary is the
  // selected count, never the raw refs.
  [CHART_TOOL_NAME]: 'Chart',
  [SVG_TOOL_NAME]: 'SVG',
  [PRESENT_VISUAL_TOOL_NAME]: 'Present visuals',
  // The Schedule family: the live registry's tool-authored `presentCall`
  // still wins when it is available. This fixed fallback keeps the card
  // identity when a Direct definition was unloaded, a historical Session has
  // no live registration, or a Remote Client only has the durable log. The
  // names are the current four-tool family plus the historical rc5 pair; no
  // other name is treated as Schedule.
  schedule_create: 'Create scheduled task',
  schedule_list: 'List scheduled tasks',
  schedule_view: 'View scheduled task',
  schedule_edit: 'Edit scheduled task',
  schedule_update: 'Update reminder',
  schedule_delete: 'Delete reminder',
  // The rc.3 Team task-board family and the wait control carry no
  // tool-authored `presentCall`, so this fixed fallback keeps the card
  // identity when a Direct definition was unloaded, a historical Session has
  // no live registration, or a Remote Client only has the durable log. Exact
  // names only; an unregistered lookalike keeps the generic Web row.
  team_task_create: 'Create team task',
  team_task_list: 'List team tasks',
  team_task_get: 'View team task',
  team_task_update: 'Update team task',
  wait_agent: 'Wait for input',
  // The rc.3 terminal tool family: a live tool-authored `presentCall` still
  // wins; these fixed names keep the folded card identity on replay/Remote
  // rows without a live registration.
  terminal_open: 'Open terminal',
  terminal_close: 'Close terminal',
  terminal_list: 'List terminals',
  user_terminal_list: 'List user terminals',
  user_terminal_read: 'Read user terminal',
}

/**
 * TUI-local titles for synthetic cards the session log produces without a
 * registry definition (local `!` shell runs, workflow bookkeeping, failure
 * lines). Same refinement mechanism as TOOL_TITLES; without these the cards
 * would fall into the generic Tool call title and lose their identity.
 */
const TUI_TOOL_TITLES: Record<string, string> = {
  shell: 'Shell',
  subagent: 'Subagent',
  workflow: 'Workflow',
  'workflow-member': 'Workflow Agent',
  error: 'Error',
  interrupted: 'Interrupted',
  // The ask_user_question tool carries no tool-owned presentation; its card
  // names the interaction (Web AskQuestionRow parity) instead of the generic
  // "Tool call" row.
  ask_user_question: 'Question',
  // The goal tools have no presentResult either; their cards name the
  // action (the same "read/create/update" vocabulary as the tool-side
  // presentCall titles) instead of the generic "Tool call" row.
  get_goal: 'Read Goal',
  create_goal: 'Create Goal',
  update_goal: 'Update Goal',
  apply_patch: 'Apply patch',
  read_image: 'Read image',
  todo_write: 'Update todo list',
  subagent_fork: 'Subagent fork',
  document_render: 'Render document',
  document_convert: 'Convert document',
  document_recalculate: 'Recalculate document',
  session_send_message: 'Send session message',
  job_output: 'Job output',
  job_list: 'List jobs',
  job_kill: 'Stop job',
  list_subagent_models: 'List subagent models',
  cordis_inspect: 'Inspect',
}

/** The goal tool family (all three share the `{"goal":…}` result shape). */
export const GOAL_TOOL_NAMES: ReadonlySet<string> = new Set(['get_goal', 'create_goal', 'update_goal'])

/**
 * The Schedule tool names that carry the fixed header fallback and the folded
 * summarizer: the current four-tool family (`create`/`list`/`view`/`edit`)
 * plus the historical `update`/`delete` pair.
 */
const SCHEDULE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'schedule_create',
  'schedule_list',
  'schedule_view',
  'schedule_edit',
  'schedule_update',
  'schedule_delete',
])

/** The recurrence kinds the Schedule task schema knows (both generations). */
const SCHEDULE_TASK_KINDS: ReadonlySet<string> = new Set([
  'after',
  'at',
  'every',
  'daily',
  'weekly',
  'cron',
  'rrule',
])

/** The current task status values. */
const SCHEDULE_TASK_STATUSES: ReadonlySet<string> = new Set(['active', 'paused', 'ended'])

/** The historical rc5 task state values (`state`, never `status`). */
const SCHEDULE_TASK_STATES: ReadonlySet<string> = new Set(['scheduled', 'overdue'])

/** The official Team task RESULT status values (a result snapshot, not live state). */
const TEAM_TASK_RESULT_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'in_progress',
  'completed',
  'deleted',
])

/** The official team_task_list status FILTER values (a deleted task is not filterable). */
const TEAM_TASK_LIST_STATUS_VALUES: ReadonlySet<string> = new Set([
  'pending',
  'in_progress',
  'completed',
])

/** The official team_task_update action enum. */
const TEAM_TASK_UPDATE_ACTIONS: ReadonlySet<string> = new Set([
  'claim',
  'release',
  'edit',
  'set_dependencies',
  'complete',
  'reopen',
  'reassign',
  'delete',
])

/** The official wait_agent timeout range, in milliseconds. */
const WAIT_AGENT_MIN_TIMEOUT_MS = 10_000
const WAIT_AGENT_MAX_TIMEOUT_MS = 3_600_000

/**
 * Tools whose folded result preview must never leak the raw result JSON
 * (web parity: the web's folded row shows only the args summary, never the
 * result). The TUI keeps its result-preview row but shows a parsed summary
 * instead — and nothing at all when the result cannot be parsed.
 *
 * `ralph`'s render already leads with a friendly line ("Ralph worker
 * reported completion after N rounds.") before the JSON report, so its
 * summary IS that first line. The four rc.3 `team_task_*` result tools and
 * `wait_agent` are safe to name here: their names collide with no subagent
 * tool. Only the SHARED `send_message` / `interrupt_agent` names stay
 * excluded — a name-keyed set cannot tell them apart from subagent tools
 * whose render text is friendly.
 */
export const FOLDED_JSON_RESULT_TOOLS: ReadonlySet<string> = new Set([
  'ralph',
  ...SCHEDULE_TOOL_NAMES,
  'cordis_inspect_list',
  'cordis_inspect_query',
  'cordis_inspect_self',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'wait_agent',
])

/** Parse a result text as JSON, tolerating a friendly prefix line before
 * the JSON document (e.g. ralph's "…\nFinal report:\n{…}"). */
function parseJsonValue(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // Fall through to the prefix-tolerant scan.
  }
  const brace = text.indexOf('{')
  const bracket = text.indexOf('[')
  const start = bracket !== -1 && (brace === -1 || bracket < brace) ? bracket : brace
  if (start > 0) {
    try {
      return JSON.parse(text.slice(start))
    } catch {
      return undefined
    }
  }
  return undefined
}

/** A non-empty string field, or undefined. */
function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Whether `value` is a non-negative safe integer. */
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** The error code of a Schedule result object, when it declares one. */
function scheduleErrorCode(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return stringField((value as Record<string, unknown>).code)
}

/**
 * The folded summary of one canonical Schedule task value: `<kind> · <status>`
 * for the current schema, `<kind> · <state>` for the historical rc5 schema.
 * A task whose kind or status/state is absent or outside the upstream enums
 * is never claimed — the caller then shows no preview.
 */
function scheduleTaskSummary(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const kind = stringField(record.kind)
  if (kind === undefined || !SCHEDULE_TASK_KINDS.has(kind)) return undefined
  // `status` and `state` are different generations' enums: an rc5-shaped
  // `state` never validates as a status (and vice versa).
  const status = record.status
  const state = record.state
  if (status !== undefined) {
    return typeof status === 'string' && SCHEDULE_TASK_STATUSES.has(status) ? `${kind} · ${status}` : undefined
  }
  if (typeof state === 'string' && SCHEDULE_TASK_STATES.has(state)) return `${kind} · ${state}`
  return undefined
}

/**
 * The folded summary of one current-schema `schedule_list` page: a page with
 * no items and no tasks says `no scheduled tasks`, any other page reports
 * `<shown> of <total> scheduled`. The counts must agree with the items array
 * and stay non-negative; an offset beyond the last item is a LEGAL empty page
 * (the service allows it), so no `offset <= total` rule is imposed here.
 */
function schedulePageSummary(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const items = record.items
  if (!Array.isArray(items)) return undefined
  const shown = record.shown
  const total = record.total
  const limit = record.limit
  const offset = record.offset
  if (!isNonNegativeInteger(shown) || !isNonNegativeInteger(total)) return undefined
  if (!isNonNegativeInteger(limit) || limit === 0 || !isNonNegativeInteger(offset)) return undefined
  if (shown !== items.length || total < shown) return undefined
  // A list page proves its task rows: a malformed entry (no legal kind, or no
  // legal status/state) makes the whole page unprovable instead of silently
  // counting a pseudo-task.
  if (!items.every(item => scheduleTaskSummary(item) !== undefined)) return undefined
  return items.length === 0 && total === 0 ? 'no scheduled tasks' : `${shown} of ${total} scheduled`
}

/**
 * The folded one-line summary of one official Team task result snapshot
 * (`team_task_create` / `get` / `update`). Validates only the fields this row
 * actually prints — `id`, `revision`, `status`, the optional `owner` and
 * `ready` — never the whole upstream schema. An error-code object, a mixed
 * error object, an unknown status or a missing/mistyped identity field yields
 * undefined, so the row keeps its `isError` / error identity and invents no
 * success phrase. `ownerName` / `ownerId` are NEVER used as an owner fallback;
 * an absent owner renders `unowned`. `ready` is a pending-only snapshot fact
 * (ready=false is not "blocked"), and `status:deleted` is a team-task state,
 * not a filesystem deletion.
 */
function teamTaskSummary(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  // An error object is the tool's failure identity, not a task snapshot.
  if (stringField(record.code) !== undefined) return undefined
  if (typeof record.id !== 'string' || record.id === '') return undefined
  const revision = record.revision
  if (!isNonNegativeInteger(revision)) return undefined
  const status = record.status
  if (typeof status !== 'string' || !TEAM_TASK_RESULT_STATUSES.has(status)) return undefined
  const ready = record.ready
  if (typeof ready !== 'boolean') return undefined
  const owner = record.owner
  if (owner !== undefined && typeof owner !== 'string') return undefined
  const parts: string[] = [status]
  if (status === 'pending' && ready) parts.push('ready')
  parts.push(owner !== undefined && owner !== '' ? `owner ${owner}` : 'unowned')
  parts.push(`rev ${revision}`)
  return parts.join(' · ')
}

/**
 * The folded summary of one `team_task_list` page: `no team tasks`,
 * `N team task(s)`, with ` · more` when the page reports a next cursor.
 * Every task must prove the same minimum identity the single card prints — a
 * single malformed entry makes the WHOLE page unprovable rather than
 * miscounting a pseudo-task. There is no `N of total`: the official value
 * carries no total.
 */
function teamTaskListSummary(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (stringField(record.code) !== undefined) return undefined
  const tasks = record.tasks
  if (!Array.isArray(tasks)) return undefined
  if (!tasks.every(task => teamTaskSummary(task) !== undefined)) return undefined
  const nextCursor = record.nextCursor
  if (nextCursor !== undefined && !isNonNegativeInteger(nextCursor)) return undefined
  const base = tasks.length === 0 ? 'no team tasks' : `${tasks.length} team task${tasks.length === 1 ? '' : 's'}`
  return nextCursor === undefined ? base : `${base} · more`
}

/**
 * The folded summary of one `wait_agent` result: `input pending` for
 * `{timedOut:false}` (new input waits for the model) and `timed out` for
 * `{timedOut:true}` (the wait window elapsed — NOT a task or agent outcome).
 * Any other shape yields undefined; this never claims an agent finished.
 */
function waitAgentSummary(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (stringField(record.code) !== undefined) return undefined
  if (record.timedOut === false) return 'input pending'
  if (record.timedOut === true) return 'timed out'
  return undefined
}

/**
 * The folded preview summary for one of {@link FOLDED_JSON_RESULT_TOOLS}:
 * a short human phrase derived from the parsed result JSON. Returns
 * undefined when nothing useful can be derived — the caller then shows NO
 * folded result preview (web parity), never the raw JSON.
 * @param name - the tool name.
 * @param text - the settled result text.
 */
export function foldedResultSummaryFor(name: string, text: string): string | undefined {
  if (name === 'ralph') {
    // The render text leads with a friendly line before the JSON report;
    // that line is the best folded summary. A bare-JSON result (e.g. a
    // replay without the render prefix) falls back to status/rounds. The
    // JSON decision is made on the TRIMMED first line so a result that
    // legally starts with whitespace before its JSON document never leaks
    // the raw machine text as a human phrase.
    const line = firstLine(text).trim()
    if (line !== '' && !line.startsWith('{') && !line.startsWith('[')) return line
    const parsed = parseJsonValue(text)
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>
      const status = stringField(record.status)
      const rounds = typeof record.roundsStarted === 'number' ? String(record.roundsStarted) : undefined
      const parts = [status, rounds === undefined ? undefined : `${rounds} rounds`].filter((part): part is string => part !== undefined)
      return parts.length === 0 ? undefined : parts.join(' · ')
    }
    return undefined
  }
  const parsed = parseJsonValue(text)
  if (name === 'team_task_create' || name === 'team_task_get' || name === 'team_task_update') {
    return teamTaskSummary(parsed)
  }
  if (name === 'team_task_list') return teamTaskListSummary(parsed)
  if (name === 'wait_agent') return waitAgentSummary(parsed)
  if (name === 'schedule_list') {
    // The rc5 result is the bare task array (historical replay only); each
    // entry must still prove a canonical Task, never a pseudo-object.
    if (Array.isArray(parsed)) {
      if (!parsed.every(item => scheduleTaskSummary(item) !== undefined)) return undefined
      return parsed.length === 0 ? 'no scheduled jobs' : `${parsed.length} scheduled`
    }
    const code = scheduleErrorCode(parsed)
    if (code !== undefined) return code
    return schedulePageSummary(parsed)
  }
  if (name === 'schedule_create' || name === 'schedule_view' || name === 'schedule_update') {
    const code = scheduleErrorCode(parsed)
    if (code !== undefined) return code
    return scheduleTaskSummary(parsed)
  }
  if (name === 'schedule_edit') {
    // An error code is the authoritative outcome and is never rendered as a
    // success phrase; a delete success is the `deleted: true` receipt.
    const code = scheduleErrorCode(parsed)
    if (code !== undefined) return code
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      && (parsed as Record<string, unknown>).deleted === true) return 'deleted'
    return scheduleTaskSummary(parsed)
  }
  if (name === 'schedule_delete') {
    // The rc5 not-found receipt (`deleted:false` + `schedule_not_found`) is
    // the ONE documented pairing where the boolean receipt is the phrase.
    // Every OTHER explicit error code is authoritative and is never replaced
    // by a success-shaped or contradictory boolean field.
    const code = scheduleErrorCode(parsed)
    const deleted = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).deleted
      : undefined
    if (code !== undefined && !(code === 'schedule_not_found' && deleted === false)) return code
    if (deleted === true) return 'deleted'
    if (deleted === false) return 'not found'
    return undefined
  }
  if (name === 'cordis_inspect_list') {
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const providers = (parsed as Record<string, unknown>).providers
    if (Array.isArray(providers)) return providers.length === 0 ? 'no providers' : `${providers.length} providers`
    return undefined
  }
  if (name === 'cordis_inspect_query') {
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as Record<string, unknown>
    const parts = [stringField(record.platform), stringField(record.provider), stringField(record.method)]
      .filter((part): part is string => part !== undefined)
    return parts.length === 0 ? undefined : parts.join(' · ')
  }
  if (name === 'cordis_inspect_self') {
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const mode = stringField((parsed as Record<string, unknown>).mode)
    return mode === undefined ? undefined : `mode ${mode}`
  }
  return undefined
}

/** The small semantic model used by host fallback cards for action tools. */
export interface CompactToolPresentation {
  /** Human-facing action title, e.g. `Send message`. */
  readonly title: string
  /** Stable identity shown in the card header (target, session, or scope). */
  readonly summary?: string
  /** User-meaningful call input retained for the folded preview. */
  readonly payload?: string
  /** A meaningful settled result, or an error identity. */
  readonly result?: string
}

/** Structured failure information available on a transcript tool card. */
export interface CompactToolPresentationOptions {
  readonly isError?: boolean
  readonly error?: { readonly name: string; readonly code: string }
}

/** Counting semantics of one list_agents snapshot. `idle` counts rc.1 replay
 *  rows; `ready` counts resumable inactive children; every unrecognized or
 *  damaged row (rc.2 `corrupt`/`unsupported`/`unavailable`, a diagnostic row,
 *  a malformed entry) is ONLY a diagnostic, never an idle/ready agent. */
export interface AgentListSummary {
  readonly total: number
  readonly running: number
  readonly idle: number
  readonly ready: number
  readonly diagnostics?: number
}

export interface SendMessageCallPresentation {
  readonly target: string
  readonly message: string
}

export interface TerminalSendCallPresentation {
  readonly sessionId: string
  readonly text: string
}

export interface InterruptAgentCallPresentation {
  readonly target: string
}

export interface ListAgentsCallPresentation {
  /** The historical rc.1 `scope` argument, ONLY when the persisted call
   *  declared it. rc.2 `list_agents` takes no arguments and lists the whole
   *  tree (including the root `lead`), so a new call carries no scope. */
  readonly scope?: 'children' | 'descendants'
}

/** The declared files in one `present` call, kept separate from execution. */
export interface PresentCallPresentation {
  readonly files: readonly {
    readonly path: string
    readonly description?: string
  }[]
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Parse standard and Agent Teams-compatible send_message arguments. */
export function sendMessageCallPresentation(argsRaw: string): SendMessageCallPresentation | undefined {
  const parsed = parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const args = parsed as Record<string, unknown>
  // Target priority: rc.2 `agent` (the official name/id field) → rc.1 `agent_id`
  // (historical replay) → `target` (historical Agent Teams rows). Display only:
  // the persisted model tool call is never rewritten.
  const target = nonBlankString(args.agent)
    ?? nonBlankString(args.agent_id)
    ?? nonBlankString(args.target)
  if (target === undefined || typeof args.message !== 'string') return undefined
  return { target, message: args.message }
}

/** Parse standard and Agent Teams-compatible interrupt_agent arguments. */
export function interruptAgentCallPresentation(argsRaw: string): InterruptAgentCallPresentation | undefined {
  const parsed = parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const args = parsed as Record<string, unknown>
  const target = nonBlankString(args.agent)
    ?? nonBlankString(args.agent_id)
    ?? nonBlankString(args.target)
  return target === undefined ? undefined : { target }
}

/** Parse the terminal_send identity and payload. */
export function terminalSendCallPresentation(argsRaw: string): TerminalSendCallPresentation | undefined {
  const parsed = parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const args = parsed as Record<string, unknown>
  const sessionId = nonBlankString(args.sessionId)
  if (sessionId === undefined || typeof args.text !== 'string') return undefined
  if (args.submit !== undefined && typeof args.submit !== 'boolean') return undefined
  if (args.run_in_background !== undefined && typeof args.run_in_background !== 'boolean') return undefined
  return { sessionId, text: args.text }
}

/** Parse list_agents arguments without consulting any live registry. */
export function listAgentsCallPresentation(argsRaw: string): ListAgentsCallPresentation | undefined {
  // rc.2 records the no-parameter tool as `{}` (an older replay can retain an
  // empty argument string): both name no scope. A persisted rc.1 `scope` is
  // still parsed for historical display only.
  const parsed = argsRaw.trim() === '' ? {} : parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const scope = (parsed as Record<string, unknown>).scope
  if (scope === undefined) return {}
  return scope === 'children' || scope === 'descendants' ? { scope } : undefined
}

/** Parse the display-only file declarations from a `present` call. */
export function presentCallPresentation(argsRaw: string): PresentCallPresentation | undefined {
  const parsed = parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const files = (parsed as Record<string, unknown>).files
  if (!Array.isArray(files)) return undefined
  const presented: Array<{ path: string; description?: string }> = []
  for (const file of files) {
    if (typeof file !== 'object' || file === null || Array.isArray(file)) return undefined
    const value = file as Record<string, unknown>
    if (typeof value.path !== 'string' || value.path.trim() === '') return undefined
    if (value.description !== undefined && typeof value.description !== 'string') return undefined
    presented.push({
      path: value.path,
      ...(value.description === undefined ? {} : { description: value.description }),
    })
  }
  return { files: presented }
}

/** Count one structured list_agents snapshot. */
function summarizeAgentEntries(entries: readonly unknown[]): AgentListSummary {
  let running = 0
  let idle = 0
  let ready = 0
  let diagnostics = 0
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      diagnostics += 1
      continue
    }
    const value = entry as Record<string, unknown>
    if (value.kind === 'diagnostic') {
      diagnostics += 1
      continue
    }
    // The standard snapshot uses `kind: child`; Agent Teams returns member
    // rows without a kind. A recognized status is enough for the latter:
    // provisioning counts as running (spawning), inactive as ready (cold-
    // resumable), failed as a diagnostic.
    if (value.kind !== undefined && value.kind !== 'child' && value.kind !== 'agent') {
      diagnostics += 1
      continue
    }
    switch (value.status) {
      case 'running':
      case 'provisioning': running += 1; break
      case 'idle': idle += 1; break
      case 'ready':
      case 'inactive': ready += 1; break
      default: diagnostics += 1; break
    }
  }
  const total = running + idle + ready + diagnostics
  return { total, running, idle, ready, ...(diagnostics === 0 ? {} : { diagnostics }) }
}

/** Parse both the structured snapshot and the standard rendered text. */
export function summarizeAgentListResult(text: string): AgentListSummary | undefined {
  const parsed = parseJsonValue(text)
  if (Array.isArray(parsed)) return summarizeAgentEntries(parsed)

  const trimmed = text.trim()
  if (trimmed === '(no subagents)') return { total: 0, running: 0, idle: 0, ready: 0 }
  if (trimmed === '') return undefined
  let running = 0
  let idle = 0
  let ready = 0
  let diagnostics = 0
  let matched = 0
  for (const line of trimmed.split(/\r\n|\r|\n/)) {
    // The official row is `<name> [status] — <description>`. Only the status
    // FIELD before the description separator is authoritative: an agent
    // description is untrusted model text and may contain `[running]`,
    // `[inactive]`, `[corrupt]`, … without changing the row's status.
    const separator = line.search(/\s—\s/u)
    const statusField = separator === -1 ? line : line.slice(0, separator)
    if (/\[running\](?:\s|$)/.test(statusField)) { running += 1; matched += 1; continue }
    if (/\[idle\](?:\s|$)/.test(statusField)) { idle += 1; matched += 1; continue }
    // rc.2's real render marks a non-running, resumable child `inactive`.
    if (/\[inactive\](?:\s|$)/.test(statusField)) { ready += 1; matched += 1; continue }
    if (/\[ready\](?:\s|$)/.test(statusField)) { ready += 1; matched += 1; continue }
    if (/\[diagnostic:[^\]]+\]/.test(statusField)) { diagnostics += 1; matched += 1; continue }
    // Any other bracketed status token is an unrecognized row: count it as a
    // diagnostic instead of silently dropping it (mirrors the structured
    // path's default branch, so a mixed snapshot never undercounts `total`).
    if (/\[[a-z][^\]]*\]/.test(statusField)) { diagnostics += 1; matched += 1 }
  }
  if (matched === 0) return undefined
  const total = running + idle + ready + diagnostics
  return { total, running, idle, ready, ...(diagnostics === 0 ? {} : { diagnostics }) }
}

/** Format a list snapshot without treating diagnostics as agents. */
export function formatAgentListSummary(summary: AgentListSummary): string {
  if (summary.total === 0) return 'no subagents'
  const agents = summary.running + summary.idle + summary.ready
  const diagnostics = summary.diagnostics ?? 0
  const parts = [
    diagnostics > 0 ? `${summary.total} ${summary.total === 1 ? 'entry' : 'entries'}` : `${agents} ${agents === 1 ? 'agent' : 'agents'}`,
  ]
  if (summary.running > 0) parts.push(`${summary.running} running`)
  if (summary.idle > 0) parts.push(`${summary.idle} idle`)
  if (summary.ready > 0) parts.push(`${summary.ready} ready`)
  if (diagnostics > 0) parts.push(`${diagnostics} ${diagnostics === 1 ? 'diagnostic' : 'diagnostics'}`)
  return parts.join(' · ')
}

/** A compact result line for a non-JSON action acknowledgement/error. */
function firstActionResultDetail(text: string): string | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  const parsed = parseJsonValue(text)
  if (typeof parsed === 'string') return firstLine(parsed)
  // A malformed/unknown object is still protocol noise; never expose it as a
  // folded preview merely because it failed to parse.
  if (parsed !== undefined || /^[\[{]/.test(trimmed)) return undefined
  return firstLine(trimmed)
}

/** Pull a human detail out of a structured action error without raw JSON. */
function actionErrorDetail(text: string): string | undefined {
  const parsed = parseJsonValue(text)
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const value = parsed as Record<string, unknown>
    const code = nonBlankString(value.code)
    const message = nonBlankString(value.message ?? value.error ?? value.detail ?? value.reason)
    if (code !== undefined && message !== undefined) return `${code}: ${message}`
    return message ?? code
  }
  // Failure text is user-facing evidence, even when a malformed JSON-looking
  // payload cannot be safely summarized. Success-only protocol-noise rules do
  // not get to hide an error.
  const detail = firstActionResultDetail(text)
  return detail ?? (text.trim() === '' ? undefined : firstLine(text.trim()))
}

/** Combine a structured error identity with any safe human detail. */
function actionErrorResult(text: string, options: CompactToolPresentationOptions): string | undefined {
  const identity = options.error === undefined ? undefined : `${options.error.name}: ${options.error.code}`
  const detail = actionErrorDetail(text)
  return identity === undefined ? detail : detail === undefined ? identity : `${identity}: ${detail}`
}

const ACKNOWLEDGEMENT_STATUSES = new Set(['accepted', 'completed', 'delivered', 'ok', 'sent', 'success'])

/** Derive a meaningful result for one action tool; receipt-only results vanish. */
function actionResultSummary(
  kind: 'send_message' | 'terminal_send' | 'interrupt_agent',
  text: string,
): string | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  const parsed = parseJsonValue(text)
  if (kind === 'terminal_send') {
    // Foreground terminal output is useful only in the expanded body; the
    // folded card keeps the sent text. A background job id is the exception:
    // it is new information the user needs for job_output/job_kill.
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const value = parsed as Record<string, unknown>
      if (nonBlankString(value.status)?.toLowerCase() === 'queued') return 'queued'
      if (value.kind === 'background') {
        const jobId = nonBlankString(value.jobId)
        return jobId === undefined ? undefined : `started background job ${jobId}`
      }
      return undefined
    }
    const value = typeof parsed === 'string' ? firstLine(parsed) : firstLine(trimmed)
    if (/^started background job\b/i.test(value)) return value
    return /\bqueued\b/i.test(value) ? 'queued' : undefined
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const value = parsed as Record<string, unknown>
    const status = nonBlankString(value.status)?.toLowerCase()
    if (status === 'queued') return 'queued'
    if (status !== undefined && !ACKNOWLEDGEMENT_STATUSES.has(status)) return status
    if (kind === 'interrupt_agent') {
      const previous = nonBlankString(value.previousStatus)
      if (previous !== undefined) return `was ${previous}`
    }
    return undefined
  }
  const value = typeof parsed === 'string' ? firstLine(parsed) : firstLine(trimmed)
  if (value === '') return undefined
  if (kind === 'send_message' && /^message\s+(?:delivered|sent|accepted)\b/i.test(value)) return /\bqueued\b/i.test(value) ? 'queued' : undefined
  if (kind === 'interrupt_agent' && /^interrupt\s+requested\s+for\s+agent\b/i.test(value)) return undefined
  // Bare acknowledgement words are the same receipt class as their JSON
  // equivalents and never add folded-card information (the terminal_send
  // branch above already returned for every non-queued result).
  if (/^(?:ok|accepted|done|success|succeeded|sent|delivered)$/i.test(value)) return undefined
  return firstActionResultDetail(value)
}

/**
 * Derive action semantics from the recorded call/result only. This is the
 * host fallback boundary: extension-owned renderers still take precedence in
 * the TUI, while replay remains deterministic and registry-independent.
 */
export function compactToolPresentation(
  name: string,
  argsRaw: string,
  result = '',
  options: CompactToolPresentationOptions = {},
): CompactToolPresentation | undefined {
  // `present` keeps a stable identity even while its streamed arguments are
  // incomplete; only a valid file list contributes the count summary.
  if (name === 'present') {
    const call = presentCallPresentation(argsRaw)
    const failed = options.isError === true || options.error !== undefined
    const resultText = failed ? actionErrorResult(result, options) : undefined
    const count = call === undefined ? undefined : `${call.files.length} ${call.files.length === 1 ? 'file' : 'files'}`
    return {
      title: 'Present files',
      ...(count === undefined ? {} : { summary: count }),
      ...(resultText === undefined ? {} : { result: resultText }),
    }
  }
  const send = name === 'send_message' ? sendMessageCallPresentation(argsRaw) : undefined
  if (send !== undefined) {
    const failed = options.isError === true || options.error !== undefined
    const resultText = failed
      ? actionErrorResult(result, options)
      : actionResultSummary('send_message', result)
    return {
      title: 'Send message', summary: send.target, payload: send.message,
      ...(resultText === undefined ? {} : { result: resultText }),
    }
  }

  const terminal = name === 'terminal_send' ? terminalSendCallPresentation(argsRaw) : undefined
  if (terminal !== undefined) {
    const failed = options.isError === true || options.error !== undefined
    const resultText = failed
      ? actionErrorResult(result, options)
      : actionResultSummary('terminal_send', result)
    return {
      title: 'Terminal', summary: terminal.sessionId, payload: terminal.text,
      ...(resultText === undefined ? {} : { result: resultText }),
    }
  }

  const interrupt = name === 'interrupt_agent' ? interruptAgentCallPresentation(argsRaw) : undefined
  if (interrupt !== undefined) {
    const failed = options.isError === true || options.error !== undefined
    const resultText = failed
      ? actionErrorResult(result, options)
      : actionResultSummary('interrupt_agent', result)
    return {
      title: 'Interrupt agent', summary: interrupt.target,
      ...(resultText === undefined ? {} : { result: resultText }),
    }
  }

  const list = name === 'list_agents' ? listAgentsCallPresentation(argsRaw) : undefined
  if (list !== undefined) {
    const failed = options.isError === true || options.error !== undefined
    const summary = failed
      ? actionErrorResult(result, options)
      : (() => {
        const snapshot = summarizeAgentListResult(result)
        return snapshot === undefined ? undefined : formatAgentListSummary(snapshot)
      })()
    return {
      title: 'List agents',
      ...(list.scope === undefined ? {} : { summary: list.scope }),
      ...(summary === undefined ? {} : { result: summary }),
    }
  }
  return undefined
}

/** Whether a valid action-tool call uses the compact semantic fallback. */
export function isCompactActionTool(name: string, argsRaw: string): boolean {
  return compactToolPresentation(name, argsRaw) !== undefined
}

/** Expanded semantic lines for action cards; list_agents keeps its history snapshot. */
export function compactToolExpandedLines(
  name: string,
  argsRaw: string,
  result = '',
  options: CompactToolPresentationOptions = {},
): string[] | undefined {
  const presentation = compactToolPresentation(name, argsRaw, result, options)
  if (presentation === undefined) return undefined
  if (name === 'present') {
    const call = presentCallPresentation(argsRaw)
    const lines = call?.files.map(file =>
      file.description === undefined || file.description === ''
        ? file.path
        : `${file.path} — ${file.description}`,
    ) ?? []
    if (presentation.result !== undefined) lines.push(presentation.result)
    return lines
  }
  if (name === 'list_agents' && options.isError !== true && options.error === undefined) {
    const parsed = parseJsonValue(result)
    if (Array.isArray(parsed)) return JSON.stringify(parsed, null, 2).split('\n')
    // The standard tool records its render() text, not the execute return:
    // preserve that readable historical snapshot verbatim when it is plain
    // text (`(no subagents)` or one row per child).
    if (result.trim() !== '') return result.split(/\r\n|\r|\n/)
  }
  const lines = presentation.payload === undefined ? [] : presentation.payload.split(/\r\n|\r|\n/)
  if (presentation.result !== undefined) lines.push(presentation.result)
  return lines
}

/** Summary key preference per variant (args-derived). */
const SUMMARY_KEYS: Record<string, string[]> = {
  bash: ['description', 'command'],
  read: ['path', 'file_path', 'url'],
  search: ['query', 'pattern', 'url'],
  write: ['path', 'file_path'],
  edit: ['path', 'file_path'],
  code: ['description'],
  others: [],
}

/** Return the formal Tool card's preferred argument summary keys. Preparing
 * extraction treats this order as the best available choice at extraction time. */
export function toolSummaryKeys(name: string): readonly string[] {
  return SUMMARY_KEYS[classifyTool(name)] ?? []
}

/** The first line of a text (the Web's ReasoningRow summary for settled rows). */
export function firstLine(text: string): string {
  const newline = text.indexOf('\n')
  return newline === -1 ? text : text.slice(0, newline)
}

/**
 * Strip the workspace root from a workspace-rooted absolute path (display
 * only), exactly like the Web's relativizeToCwd: only the workspace-root
 * prefix is peeled, both `/` and `\` separators are handled, and a path
 * outside the root is returned unchanged.
 * @param text - the path to shorten.
 * @param cwd - session workspace root; absent or empty leaves the path unchanged.
 * @returns the path relative to the workspace root, or unchanged when it is not rooted there.
 */
export function relativizeToCwd(text: string, cwd: string | undefined): string {
  if (cwd === undefined || cwd === '') return text
  const root = cwd.replace(/[/\\]+$/, '')
  if (text.startsWith(root + '/') || text.startsWith(root + '\\')) return text.slice(root.length + 1)
  return text
}

function parseArgs(argsRaw: string): unknown {
  try {
    return JSON.parse(argsRaw)
  } catch {
    return undefined
  }
}

function pickString(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

/** The display-only projection of one Codex-style apply_patch input. */
export interface ParsedApplyPatch {
  /** Distinct touched paths in operation order, including move destinations. */
  readonly files: readonly string[]
  /** Call-time diffs: additions and updates, with a move keeping its source path. */
  readonly diffs: readonly FileDiff[]
  /** Every affected path, matching the upstream presentPatchCall locations. */
  readonly locations: readonly FileLocation[]
}

/**
 * Parse an apply_patch input for display, mirroring the upstream
 * `dsh-fs-patch` syntax and `presentPatchCall` projection without importing
 * the private sub-dependency. Invalid syntax returns undefined so the caller
 * keeps the generic card.
 */
export function parseApplyPatchInput(input: string): ParsedApplyPatch | undefined {
  const BEGIN = '*** Begin Patch'
  const END = '*** End Patch'
  const ADD = '*** Add File: '
  const DELETE = '*** Delete File: '
  const UPDATE = '*** Update File: '
  const MOVE = '*** Move to: '
  const EOF = '*** End of File'
  const WHITE_SPACE = /\p{White_Space}/u
  const trimEndWhiteSpace = (value: string): string => {
    let end = value.length
    while (end > 0 && WHITE_SPACE.test(value.charAt(end - 1))) end -= 1
    return value.slice(0, end)
  }
  const trimWhiteSpace = (value: string): string => {
    let start = 0
    while (start < value.length && WHITE_SPACE.test(value.charAt(start))) start += 1
    let end = value.length
    while (end > start && WHITE_SPACE.test(value.charAt(end - 1))) end -= 1
    return value.slice(start, end)
  }
  interface ParsedHunk {
    oldLines: string[]
    newLines: string[]
    endOfFile: boolean
  }
  type ParsedOperation =
    | { kind: 'add'; path: string; content: string }
    | { kind: 'delete'; path: string }
    | { kind: 'update'; path: string; moveTo?: string; hunks: ParsedHunk[] }

  const text = trimWhiteSpace(input)
  if (text === '') return undefined
  let lines = text.split(/\r?\n/).map(line => line.endsWith('\r') ? line.slice(0, -1) : line)
  if (
    lines.length >= 4
    && (lines[0] === '<<EOF' || lines[0] === "<<'EOF'" || lines[0] === '<<"EOF"')
    && lines.at(-1)!.endsWith('EOF')
  ) {
    lines = lines.slice(1, -1)
  }
  if (lines.length < 2 || trimWhiteSpace(lines[0]!) !== BEGIN || trimWhiteSpace(lines.at(-1)!) !== END) return undefined

  const operations: ParsedOperation[] = []
  let ended = false
  const updateClosed = (): boolean => {
    const operation = operations.at(-1)
    if (operation?.kind !== 'update') return true
    const hunk = operation.hunks.at(-1)
    return hunk !== undefined && (hunk.oldLines.length > 0 || hunk.newLines.length > 0)
  }
  const lastIndex = lines.length - 1
  for (let index = 1; index < lines.length; index += 1) {
    const raw = lines[index]!
    const isEndLine = index === lastIndex
    const operation = operations.at(-1)
    const header = operation?.kind === 'update' && !isEndLine ? trimEndWhiteSpace(raw) : trimWhiteSpace(raw)
    if (ended && !isEndLine) {
      if (trimWhiteSpace(raw) !== '') return undefined
      continue
    }
    if (header === END) {
      if (!updateClosed()) return undefined
      ended = true
      continue
    }
    if (header.startsWith(ADD)) {
      if (!updateClosed()) return undefined
      operations.push({ kind: 'add', path: header.slice(ADD.length), content: '' })
      continue
    }
    if (header.startsWith(DELETE)) {
      if (!updateClosed()) return undefined
      operations.push({ kind: 'delete', path: header.slice(DELETE.length) })
      continue
    }
    if (header.startsWith(UPDATE)) {
      if (!updateClosed()) return undefined
      operations.push({ kind: 'update', path: header.slice(UPDATE.length), hunks: [] })
      continue
    }
    if (operations.length === 0 && header.startsWith('*** Environment ID:')) return undefined
    if (operation?.kind === 'add' && raw.startsWith('+')) {
      operation.content += `${raw.slice(1)}\n`
      continue
    }
    if (operation?.kind === 'update') {
      const trimmedEnd = trimEndWhiteSpace(raw)
      const previous = operation.hunks.at(-1)
      const marker = trimmedEnd === '@@' || trimmedEnd.startsWith('@@ ')
      if (previous?.endOfFile) {
        if (trimmedEnd === '') continue
        if (!marker) return undefined
      }
      if (previous === undefined && operation.moveTo === undefined && trimmedEnd.startsWith(MOVE)) {
        operation.moveTo = trimmedEnd.slice(MOVE.length)
        continue
      }
      if (marker) {
        if (previous !== undefined && previous.oldLines.length === 0 && previous.newLines.length === 0) return undefined
        operation.hunks.push({ oldLines: [], newLines: [], endOfFile: false })
        continue
      }
      if (trimmedEnd === EOF) {
        if (previous !== undefined) {
          if (previous.oldLines.length === 0 && previous.newLines.length === 0) return undefined
          previous.endOfFile = true
        }
        continue
      }
      const prefix = raw[0]
      if (raw !== '' && prefix !== ' ' && prefix !== '+' && prefix !== '-') return undefined
      let hunk = previous
      if (hunk === undefined) {
        hunk = { oldLines: [], newLines: [], endOfFile: false }
        operation.hunks.push(hunk)
      }
      const content = raw.slice(1)
      if (prefix === '+') hunk.newLines.push(content)
      else if (prefix === '-') hunk.oldLines.push(content)
      else {
        hunk.oldLines.push(content)
        hunk.newLines.push(content)
      }
      continue
    }
    return undefined
  }
  if (!ended || !updateClosed()) return undefined

  const files: string[] = []
  const seen = new Set<string>()
  const addPath = (path: string): void => {
    if (seen.has(path)) return
    seen.add(path)
    files.push(path)
  }
  const diffs: FileDiff[] = []
  for (const operation of operations) {
    addPath(operation.path)
    if (operation.kind === 'add') {
      diffs.push({ path: operation.path, oldText: null, newText: operation.content })
    } else if (operation.kind === 'update') {
      if (operation.moveTo !== undefined) addPath(operation.moveTo)
      const oldText = operation.hunks.flatMap(hunk => hunk.oldLines).join('\n')
      const newText = operation.hunks.flatMap(hunk => hunk.newLines).join('\n')
      diffs.push({ path: operation.path, oldText: oldText === '' ? null : oldText, newText })
    }
  }
  return { files, diffs, locations: files.map(path => ({ path })) }
}

/** The summary key preference for one row variant, falling back to the first
 * string arg value, then to the raw args text (Web deriveSummary). */
function deriveSummary(name: string, argsRaw: string): string {
  const parsed = parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null) return firstLine(argsRaw)
  const args = parsed as Record<string, unknown>
  const picked = pickString(args, toolSummaryKeys(name))
  if (picked !== undefined) return firstLine(picked)
  for (const value of Object.values(args)) {
    if (typeof value === 'string' && value !== '') return firstLine(value)
  }
  return firstLine(argsRaw)
}

/**
 * Tool-specific args summaries for tools whose natural one-line identity is
 * not a raw arg value (Web TodoRow/AskQuestionRow parity): `todo_write`
 * reads `done/total done` plus the first active item, `ask_user_question`
 * reads the first question text. Returns undefined for every other tool,
 * letting the generic derivation own the summary.
 * @param name - the tool name.
 * @param argsRaw - the raw arguments JSON.
 * @returns the tool-specific summary, or undefined when none applies.
 */
function summarizeToolArgs(name: string, argsRaw: string, cwd?: string): string | undefined {
  if (
    name === 'team_task_create'
    || name === 'team_task_list'
    || name === 'team_task_get'
    || name === 'team_task_update'
  ) {
    // The fixed rc.3 Team fallback reads ONLY documented identity/filter fields
    // and never falls through to the generic first-string derivation (which
    // would leak a description, a prompt-shaped value or raw JSON). An absent,
    // mistyped or unparseable arguments value keeps the fixed title with an
    // empty summary.
    const parsedArgs = parseArgs(argsRaw)
    if (typeof parsedArgs !== 'object' || parsedArgs === null || Array.isArray(parsedArgs)) return ''
    const args = parsedArgs as Record<string, unknown>
    if (name === 'team_task_create') {
      const subject = args.subject
      return typeof subject === 'string' ? firstLine(subject) : ''
    }
    if (name === 'team_task_get') {
      const taskId = args.task_id
      return typeof taskId === 'string' ? firstLine(taskId) : ''
    }
    if (name === 'team_task_update') {
      // The official action enum plus the task id form the one-line identity;
      // subject/description/owner/expected_revision are request values, never
      // the identity.
      const action = args.action
      const taskId = args.task_id
      if (typeof action !== 'string' || !TEAM_TASK_UPDATE_ACTIONS.has(action)) return ''
      if (typeof taskId !== 'string' || taskId === '') return ''
      return `${action} · ${taskId}`
    }
    // team_task_list: only verifiable filters, in the official display order.
    // cursor/limit are execution parameters, never identity. The official tool
    // rejects any call where BOTH an owner key and an unowned key are present
    // (regardless of value, e.g. owner:""), so that pair shows no guessed filter.
    const parts: string[] = []
    const status = args.status
    if (typeof status === 'string' && TEAM_TASK_LIST_STATUS_VALUES.has(status)) parts.push(`status ${status}`)
    if (args.owner !== undefined && args.unowned !== undefined) return ''
    const ownerValid = typeof args.owner === 'string' && args.owner !== ''
    const unownedValid = typeof args.unowned === 'boolean'
    if (ownerValid) parts.push(`owner ${args.owner as string}`)
    if (unownedValid) parts.push(`unowned ${args.unowned === true ? 'yes' : 'no'}`)
    if (typeof args.ready === 'boolean') parts.push(`ready ${args.ready ? 'yes' : 'no'}`)
    return parts.join(' · ')
  }
  if (name === 'wait_agent') {
    // Only an explicit LEGAL timeout is identity; an omitted/invalid value
    // shows nothing (never the implied 30s default as a confirmed fact).
    const parsedArgs = parseArgs(argsRaw)
    if (typeof parsedArgs !== 'object' || parsedArgs === null || Array.isArray(parsedArgs)) return ''
    const timeoutMs = (parsedArgs as Record<string, unknown>).timeout_ms
    if (
      typeof timeoutMs === 'number'
      && Number.isSafeInteger(timeoutMs)
      && timeoutMs >= WAIT_AGENT_MIN_TIMEOUT_MS
      && timeoutMs <= WAIT_AGENT_MAX_TIMEOUT_MS
    ) {
      return `${timeoutMs} ms`
    }
    return ''
  }
  if (
    name === 'job_output'
    || name === 'job_list'
    || name === 'job_kill'
    || name === 'list_subagent_models'
    || name === 'cordis_inspect'
  ) {
    // These tools read only their documented identity fields; an empty or
    // structured argument object must never leak raw JSON into the header.
    const parsedArgs = parseArgs(argsRaw)
    if (typeof parsedArgs !== 'object' || parsedArgs === null || Array.isArray(parsedArgs)) return ''
    const args = parsedArgs as Record<string, unknown>
    if (name === 'job_list') return ''
    if (name === 'job_output' || name === 'job_kill') {
      const jobId = nonBlankString(args.job_id)
      return jobId === undefined ? '' : firstLine(jobId)
    }
    if (name === 'list_subagent_models') {
      return [nonBlankString(args.provider), nonBlankString(args.model)]
        .filter((part): part is string => part !== undefined)
        .map(firstLine)
        .join(' · ')
    }
    const query = args.query
    if (typeof query !== 'object' || query === null || Array.isArray(query)) return ''
    const record = query as Record<string, unknown>
    return [nonBlankString(record.platform), nonBlankString(record.provider), nonBlankString(record.method)]
      .filter((part): part is string => part !== undefined)
      .map(firstLine)
      .join(' · ')
  }
  if (SCHEDULE_TOOL_NAMES.has(name)) {
    // The fixed Schedule fallback reads ONLY the documented identity field:
    // never the prompt/instruction (a raw-args fallback would leak it) and
    // never an arbitrary JSON key. An absent, mistyped or UNPARSEABLE
    // arguments value keeps the fixed card title with an empty summary
    // instead of falling through to the generic first-string derivation.
    const parsedArgs = parseArgs(argsRaw)
    if (typeof parsedArgs !== 'object' || parsedArgs === null || Array.isArray(parsedArgs)) return ''
    const args = parsedArgs as Record<string, unknown>
    if (name === 'schedule_list') return ''
    if (name === 'schedule_create') {
      const title = args.title
      return typeof title === 'string' ? firstLine(title) : ''
    }
    const id = args.id
    return typeof id === 'string' ? firstLine(id) : ''
  }
  if (
    name === 'terminal_open'
    || name === 'terminal_close'
    || name === 'terminal_list'
    || name === 'user_terminal_list'
    || name === 'user_terminal_read'
  ) {
    // Only the documented identity fields are header material: an absent,
    // mistyped or unparseable argument object keeps the fixed title with an
    // empty summary instead of leaking raw JSON or unrelated request fields.
    const parsedArgs = parseArgs(argsRaw)
    if (typeof parsedArgs !== 'object' || parsedArgs === null || Array.isArray(parsedArgs)) return ''
    const args = parsedArgs as Record<string, unknown>
    if (name === 'terminal_list' || name === 'user_terminal_list') return ''
    if (name === 'terminal_close') {
      const sessionId = nonBlankString(args.sessionId)
      return sessionId === undefined ? '' : firstLine(sessionId)
    }
    if (name === 'user_terminal_read') {
      const id = nonBlankString(args.id)
      if (id === undefined) return ''
      const lines = args.lines
      return typeof lines === 'number' && Number.isSafeInteger(lines) && lines > 0
        ? `${firstLine(id)} · ${lines} lines`
        : firstLine(id)
    }
    const identity = nonBlankString(args.name) ?? nonBlankString(args.type)
    const openCwd = nonBlankString(args.cwd)
    return [
      ...(identity === undefined ? [] : [firstLine(identity)]),
      ...(openCwd === undefined ? [] : [relativizeToCwd(firstLine(openCwd), cwd)]),
    ].join(' · ')
  }
  const parsed = parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const args = parsed as Record<string, unknown>
  if (SUBAGENT_TOOL_NAMES.has(name)) {
    const clean = (value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined
      const trimmed = value.trim()
      return trimmed === '' || /[\r\n]/u.test(trimmed) ? undefined : trimmed
    }
    const subagentName = clean(args.name)
    const description = clean(args.description)
    if (subagentName !== undefined && description !== undefined && subagentName !== description) {
      return `${subagentName} · ${description}`
    }
    return subagentName ?? description
  }
  if (name === 'apply_patch') {
    const patchInput = args.input
    if (typeof patchInput !== 'string') return undefined
    const patch = parseApplyPatchInput(patchInput)
    if (patch === undefined) return undefined
    if (patch.files.length === 0) return ''
    const first = relativizeToCwd(patch.files[0]!, cwd)
    return patch.files.length === 1 ? first : `${first} (+${patch.files.length - 1})`
  }
  if (name === 'document_render' || name === 'document_convert' || name === 'document_recalculate') {
    const input = args.input
    return typeof input === 'string' && input !== '' ? relativizeToCwd(input, cwd) : undefined
  }
  if (name === 'web_search') {
    const queries = args.queries
    if (Array.isArray(queries) && queries.every(query => typeof query === 'string')) {
      const joined = queries.filter(query => query !== '').map(query => firstLine(query)).join(', ')
      if (joined !== '') return joined
    }
  }
  if (name === 'ask_user_question') {
    const questions = args.questions
    if (!Array.isArray(questions) || questions.length === 0) return undefined
    const first = questions[0]
    if (typeof first !== 'object' || first === null) return undefined
    const question = (first as Record<string, unknown>).question
    if (typeof question !== 'string' || question === '') return undefined
    return firstLine(question)
  }
  if (name === 'create_goal') {
    // The objective is the goal's one-line identity (a raw args dump would
    // leak the whole JSON object).
    const objective = args.objective
    return typeof objective === 'string' && objective !== '' ? firstLine(objective) : undefined
  }
  if (name === 'update_goal') {
    // The action names the update (`edit` / `pause` / `resume` / …); the
    // goal_id and revision are bookkeeping, not identity.
    const action = args.action
    return typeof action === 'string' && action !== '' ? action : undefined
  }
  if (name === 'get_goal') {
    // Empty args: an empty summary keeps the header to the title alone
    // instead of leaking the raw `{}`.
    return ''
  }
  if (name === 'skill') {
    // The skill name is the call's one-line identity (the fallback header
    // reads `Load skill · <name>` — plan §7.3).
    const skillName = args.name
    return typeof skillName === 'string' && skillName !== '' ? firstLine(skillName) : undefined
  }
  if (name === CHART_TOOL_NAME || name === SVG_TOOL_NAME) {
    // The supplied figure title is the row's identity. Falling through to the
    // generic first-string rule would show the chart `kind` (or an arbitrary
    // JSON key order) instead.
    const title = args.title
    return typeof title === 'string' && title !== '' ? firstLine(title) : undefined
  }
  if (name === PRESENT_VISUAL_TOOL_NAME) {
    // The count is the call's one-line identity; the refs are machine
    // identities that belong to no header.
    const count = Array.isArray(args.visuals) ? args.visuals.length : 0
    return count === 0 ? undefined : `${count} visual${count === 1 ? '' : 's'}`
  }
  if (name !== 'todo_write') return undefined
  const todos = args.todos
  if (!Array.isArray(todos)) return undefined
  const done = todos.filter(todo =>
    typeof todo === 'object' && todo !== null && (todo as Record<string, unknown>).status === 'completed',
  ).length
  const active = todos.find(todo =>
    typeof todo === 'object' && todo !== null && (todo as Record<string, unknown>).status !== 'completed',
  )
  const content = active === undefined ? '' : String((active as Record<string, unknown>).content ?? '')
  return `${done}/${todos.length} done${content === '' ? '' : ` · ${firstLine(content)}`}`
}

/** The `schedule_edit` delete branch title; every other name has no dynamic
 *  fallback title (the fixed `TOOL_TITLES` entry applies). */
function scheduleEditFallbackTitle(name: string, argsRaw: string): string | undefined {
  if (name !== 'schedule_edit') return undefined
  const parsed = parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  return (parsed as Record<string, unknown>).action === 'delete' ? 'Delete scheduled task' : undefined
}

/** Classify a tool name into its row variant; unknown names are `others`. */
export function classifyTool(name: string): ToolVariant {
  return Object.prototype.hasOwnProperty.call(TOOL_VARIANTS, name) ? TOOL_VARIANTS[name]! : 'others'
}

/** The structural icon semantic per exact tool name, for synthetic cards
 * without a registry entry (the glyph itself resolves through
 * src/tui/icons.ts — fold state never stores a concrete emoji/symbol). */
const TOOL_SEMANTICS: Record<string, IconSemantic> = {
  shell: 'tool-shell',
  subagent: 'subagent',
  subagent_fork: 'subagent',
  workflow: 'workflow',
  'workflow-member': 'subagent',
  error: 'error',
  interrupted: 'interrupted',
  ask_user_question: 'question',
}

/** The icon semantic per row variant, applied to every registered tool of
 * that class. */
const VARIANT_SEMANTICS: Record<ToolVariant, IconSemantic> = {
  read: 'tool-read',
  search: 'tool-search',
  bash: 'tool-shell',
  write: 'tool-write',
  edit: 'tool-edit',
  code: 'tool-code',
  others: 'tool-generic',
}

/**
 * The card header's leading icon semantic: exact-name entries first
 * (synthetic cards), then slash commands (a control action, not a tool),
 * then the tool's row-variant semantic, then the generic tool. The renderer
 * resolves the glyph through `iconFor(semantic, iconStyle)`.
 * @param name - the tool name.
 */
export function toolIconSemantic(name: string): IconSemantic {
  const exact = Object.prototype.hasOwnProperty.call(TOOL_SEMANTICS, name) ? TOOL_SEMANTICS[name] : undefined
  if (exact !== undefined) return exact
  if (name.startsWith('/')) return 'slash-command'
  return VARIANT_SEMANTICS[classifyTool(name)]
}

/**
 * The short title used by live tool-call presentations. Known names reuse the
 * same exact-title and variant tables as formal tool cards; an unknown tool is
 * intentionally generic rather than exposing its raw model-facing name.
 */
export function toolTitle(name: string): string {
  if (name === '') return 'tool'
  const exact = Object.prototype.hasOwnProperty.call(TOOL_TITLES, name)
    ? TOOL_TITLES[name]
    : Object.prototype.hasOwnProperty.call(TUI_TOOL_TITLES, name) ? TUI_TOOL_TITLES[name] : undefined
  if (exact !== undefined) return exact
  const variant = classifyTool(name)
  return variant === 'others' ? 'Tool' : VARIANT_TITLES[variant]
}

/** The rendered card header: design title plus the relativized args summary. */
export interface ToolCardHeader {
  /** Design title (e.g. Read, Search, Bash, a tool-owned title). */
  title: string
  /** The args-derived summary, workspace-relative; empty when there are no args. */
  summary: string
}

/** One parsed read envelope: the read tool's model-facing file shape. */
export interface ReadEnvelope {
  /** The path the read reported. */
  path: string
  /** Numbered content lines inside the `<content>` body. */
  lines: { number: number; text: string }[]
  /** Total file lines, when the envelope footer reports them. */
  totalLines?: number
}

/**
 * Folded-card call preview derived from raw args alone (no tool registry
 * needed): bash/pwsh expose the command actually run (kimi ShellExecution
 * parity — the header only names the action), edit/write expose their
 * call-time old→new diff so a collapsed card already shows what changed.
 * Nothing for every other tool: their folded row keeps the single-line
 * header + result preview.
 */
export type CallPreview =
  | { kind: 'bash'; command: string; workdir?: string }
  | { kind: 'diff'; diffs: readonly FileDiff[] }
  | undefined

/** Derive the folded preview from a tool name and its raw args JSON. */
export function parseCallPreview(name: string, argsRaw: string): CallPreview {
  const parsed = parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const args = parsed as Record<string, unknown>
  if (name === 'bash' || name === 'pwsh') {
    const command = args.command
    if (typeof command !== 'string' || command === '') return undefined
    const workdir = args.workdir
    return {
      kind: 'bash',
      command,
      ...(typeof workdir === 'string' && workdir !== '' ? { workdir } : {}),
    }
  }
  if (name === 'edit') {
    const oldText = args.old_string
    const newText = args.new_string
    if (typeof oldText !== 'string' || typeof newText !== 'string') return undefined
    const path = typeof args.file_path === 'string' && args.file_path !== '' ? args.file_path : args.path
    return { kind: 'diff', diffs: [{ path: typeof path === 'string' ? path : '', oldText, newText }] }
  }
  if (name === 'write') {
    const content = args.content
    if (typeof content !== 'string' || content === '') return undefined
    const path = typeof args.file_path === 'string' && args.file_path !== '' ? args.file_path : args.path
    return { kind: 'diff', diffs: [{ path: typeof path === 'string' ? path : '', oldText: null, newText: content }] }
  }
  if (name === 'apply_patch') {
    const input = args.input
    if (typeof input !== 'string') return undefined
    const patch = parseApplyPatchInput(input)
    if (patch === undefined || patch.diffs.length === 0) return undefined
    return { kind: 'diff', diffs: patch.diffs }
  }
  return undefined
}

/**
 * Parse the read tool's model-facing envelopes from a result: one
 * `<path>…</path> <type>…</type> <content>…numbered lines…</content>` block
 * per file read. A merged group card (groupConsecutiveReads) carries several
 * consecutive envelopes, hence the plural form; the single-envelope helper
 * below is the common-case convenience.
 * @param result - the tool result text.
 * @returns every parsed envelope; empty when the result is not a read envelope.
 */
export function parseReadEnvelopes(result: string): ReadEnvelope[] {
  const out: ReadEnvelope[] = []
  const append = (path: string, body: string): void => {
    const lines: { number: number; text: string }[] = []
    let totalLines: number | undefined
    for (const raw of body.split('\n')) {
      const numbered = /^(\d+): (.*)$/.exec(raw)
      if (numbered !== null) {
        lines.push({ number: Number(numbered[1]), text: numbered[2] ?? '' })
        continue
      }
      const end = /^\(End of file - total (\d+) lines\)$/.exec(raw)
      if (end !== null) {
        totalLines = Number(end[1])
        continue
      }
      const showing = /^\(Showing lines \d+-\d+ of (\d+)\b/.exec(raw)
      if (showing !== null) totalLines = Number(showing[1])
    }
    out.push({ path, lines, ...(totalLines === undefined ? {} : { totalLines }) })
  }
  // The producer's real framing puts every tag on its own line and closes
  // after the body; only that line-anchored closing tag can end the envelope,
  // so numbered file text containing literal tags stays file text.
  const multiline = /(?:^|\n\n)<path>([^\n]*)<\/path>\n<type>[^<\n]*<\/type>\n<content>\n([\s\S]*?)\n<\/content>(?=\n\n<path>|\s*$)/g
  let match: RegExpExecArray | null
  while ((match = multiline.exec(result)) !== null) append(match[1] ?? '', match[2] ?? '')
  if (out.length > 0) return out
  // Compact single-line envelopes remain supported for replay data and older
  // fixtures; a multiline-shaped result that failed the strict framing above
  // must not fall back to this lenient form.
  if (/(?:^|\n\n)<path>[^\n]*<\/path>\n<type>[^<\n]*<\/type>\n<content>\n/.test(result)) return out
  const compact = /(?:^|\n\n)<path>([^\n]*)<\/path>\s*<type>[^<\n]*<\/type>\s*<content>([\s\S]*?)<\/content>(?=\n\n<path>|\s*$)/g
  while ((match = compact.exec(result)) !== null) {
    append(match[1] ?? '', match[2] ?? '')
  }
  return out
}

/** Parse the FIRST read envelope of a result, or undefined when none exists. */
export function parseReadEnvelope(result: string): ReadEnvelope | undefined {
  return parseReadEnvelopes(result)[0]
}

/**
 * Parse the write tool's XML confirmation envelope (`<path>…</path> <type>
 * …</type> <content>Created file</content>` — no file content is echoed).
 * The verb + path are the only material the envelope carries. A malformed
 * envelope — including a blank `<path>` — yields undefined, never a
 * partial parse (a whitespace path would surface as an invalid card row).
 * @param result - the tool result text.
 * @returns the envelope's verb and path, or undefined when the result is
 * not a well-formed write envelope.
 */
export function parseWriteEnvelope(result: string): { verb: 'Created' | 'Updated'; path: string } | undefined {
  const match = /<path>([\s\S]*?)<\/path>\s*<type>[^<]*<\/type>\s*<content>([\s\S]*?)<\/content>/.exec(result)
  if (match === null) return undefined
  const verb = /^\s*(Created|Updated)\s+file\s*$/.exec(match[2] ?? '')?.[1]
  if (verb !== 'Created' && verb !== 'Updated') return undefined
  const path = (match[1] ?? '').trim()
  if (path === '') return undefined
  return { verb, path }
}

/**
 * The folded preview suffix for a write card: ` — Created` / ` — Updated`
 * when the result is the tool's XML confirmation envelope, empty otherwise.
 * The folded row must NEVER dump the raw envelope (the read-card no-XML
 * rule; a malformed envelope yields no preview at all, not the raw text).
 * @param result - the tool result text.
 * @returns the verb suffix, or '' when the result is not a write envelope.
 */
export function writeFoldedPreview(result: string): string {
  const envelope = parseWriteEnvelope(result)
  return envelope === undefined ? '' : ` — ${envelope.verb}`
}

/**
 * Parse the skill tool's XML instruction envelope (`<skill_content
 * name="…"> <skill_resources>…</skill_resources> <skill_instructions>…
 * </skill_instructions> </skill_content>`). The name attribute is XML-
 * escaped by the producer (escapeAttr: `&amp;`/`&quot;`/`&lt;`) and is
 * decoded here; the instructions body is embedded VERBATIM by the producer
 * (skills are trusted local content), so it is returned unmodified.
 *
 * The boundaries are OUTER-envelope-aware: the opener is the first
 * `<skill_content name="…">`, the instructions opener the first
 * `<skill_instructions>` after it, and the closers the last
 * `</skill_instructions>` / `</skill_content>` — so a body that itself
 * documents envelope-shaped XML (a complete nested block, or an unclosed
 * tag) never truncates the outer body. A MALFORMED first envelope never
 * borrows a later envelope's boundaries: a second `<skill_content name="…">`
 * opener between the first opener and its instructions opener means the
 * first envelope is incomplete, and the selected instructions body must
 * close every `<skill_content name="…">` opener it contains (unmatched
 * closing tags are tolerated) — without those guards, a first envelope
 * whose own boundaries are unclosed would cross-pair with a later
 * envelope's. An unclosed `<skill_content name="…">` example inside a body
 * is indistinguishable from such a malformed concatenation and degrades to
 * a header-only card, never raw tags.
 * @param result - the tool result text.
 * @returns the envelope's name and instruction body, or undefined when the
 * result is not a well-formed skill envelope (a blank name is malformed).
 */
export function parseSkillEnvelope(result: string): { name: string; instructions: string } | undefined {
  const open = result.indexOf('<skill_content name="')
  if (open < 0) return undefined
  const nameStart = open + '<skill_content name="'.length
  const nameEnd = result.indexOf('"', nameStart)
  if (nameEnd < 0) return undefined
  const instrOpen = result.indexOf('<skill_instructions>', nameEnd)
  if (instrOpen < 0) return undefined
  // A content opener BEFORE the instructions opener belongs to a later
  // envelope: the first envelope is malformed and must be rejected, never
  // cross-paired with the later envelope's boundaries.
  const nestedOpen = result.indexOf('<skill_content name="', nameEnd)
  if (nestedOpen >= 0 && nestedOpen < instrOpen) return undefined
  const outerClose = result.lastIndexOf('</skill_content>')
  if (outerClose < instrOpen) return undefined
  const instrClose = result.lastIndexOf('</skill_instructions>', outerClose)
  if (instrClose <= instrOpen) return undefined
  // The selected body must have no UNMATCHED content opener: every
  // `<skill_content name="…">` opener inside it must be closed inside it.
  // An opener without a matching close means the first envelope's
  // instructions are not independently closed and the selected boundaries
  // would cross into a later envelope (the same shape as an unclosed nested
  // example — the malformed envelope wins and the result degrades, never
  // leaks). Unmatched closing tags are ignored: they cannot cross-pair and
  // a body documenting `</skill_content>` stays verbatim.
  const bodyRegion = result.slice(instrOpen, instrClose)
  let contentDepth = 0
  for (const token of bodyRegion.matchAll(/<skill_content name="|<\/skill_content>/g)) {
    if (token[0] === '<skill_content name="') contentDepth += 1
    else contentDepth = Math.max(0, contentDepth - 1)
  }
  if (contentDepth > 0) return undefined
  const rawName = result.slice(nameStart, nameEnd).trim()
  if (rawName === '') return undefined
  // Decode the producer's attribute escaping (&quot; → ", &lt; → <, &amp;
  // → & — in that order, so an originally-escaped literal like &amp;quot;
  // round-trips to &quot; instead of being double-decoded).
  const name = rawName
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
  let body = result.slice(instrOpen + '<skill_instructions>'.length, instrClose)
  if (body.startsWith('\n')) body = body.slice(1)
  if (body.endsWith('\n')) body = body.slice(0, -1)
  return { name, instructions: body }
}

/**
 * The folded preview suffix for a skill card: ` — N lines` (the instruction
 * body's line count — the header already carries `skill · <name>`), empty
 * otherwise. The folded row never dumps the raw `<skill_content>` block.
 * @param result - the tool result text.
 * @returns the line-count suffix, or '' when the result is not a skill
 * envelope.
 */
export function skillFoldedPreview(result: string): string {
  const envelope = parseSkillEnvelope(result)
  if (envelope === undefined) return ''
  const lines = envelope.instructions.split('\n').filter(line => line !== '').length
  return lines === 0 ? '' : ` — ${lines} lines of instructions`
}

/**
 * The human-facing body lines of one injected context row, derived from the
 * model-facing text so the expanded row never leaks the envelope's raw XML
 * (the same no-XML rule as the read/write/skill tool cards):
 *
 * - a well-formed skill envelope (`<skill_content …>` — the skill loader
 *   tool result and the user-explicit invocation injection share this
 *   shape) renders its instructions body;
 * - a `<system-reminder>`-wrapped producer (the skill catalog, workspace
 *   instructions — both bake their complete frame into the content,
 *   harness caller-owned framing) renders its content with the wrapper tag
 *   lines stripped; `<available_skills>` markers are stripped only when the
 *   pair is present, so a lone marker inside real content survives;
 * - any OTHER text returns undefined and the caller keeps its raw-body
 *   behavior (plain context rows are unchanged).
 *
 * A malformed skill envelope yields an EMPTY body, never the raw tags: the
 * header still names the producer, and the model-facing bytes are untouched
 * (presentation only).
 * @param text - the injected context message text, exactly as logged.
 * @returns the body lines to render, or undefined when no envelope shape
 * applies.
 */
export function systemContextBody(text: string): string[] | undefined {
  const skill = parseSkillEnvelope(text)
  if (skill !== undefined) return skill.instructions.split('\n')
  if (text.trimStart().startsWith('<skill_content')) return []
  const lines = text.split('\n')
  const first = lines[0]?.trim()
  const last = lines[lines.length - 1]?.trim()
  if (first !== '<system-reminder>' || last !== '</system-reminder>') return undefined
  const body = lines.slice(1, -1)
  const hasSkillsPair = body.some(line => line.trim() === '<available_skills>')
    && body.some(line => line.trim() === '</available_skills>')
  if (!hasSkillsPair) return body
  return body.filter(line => line.trim() !== '<available_skills>' && line.trim() !== '</available_skills>')
}

/**
 * Parse the read_image tool's XML confirmation envelope (`<path>…</path>
 * <type>image</type> <content>PNG image, 800x600 px, … bytes</content>`).
 * @param result - the tool result text.
 * @returns the envelope's path and the content summary line, or undefined
 * when the result is not a well-formed image envelope (blank path or blank
 * summary are malformed).
 */
export function parseImageEnvelope(result: string): { path: string; summary: string } | undefined {
  const match = /<path>([\s\S]*?)<\/path>\s*<type>image<\/type>\s*<content>\s*\n?\s*([\s\S]*?)\s*\n?\s*<\/content>/.exec(result)
  if (match === null) return undefined
  const path = (match[1] ?? '').trim()
  const summary = (match[2] ?? '').trim()
  if (path === '' || summary === '') return undefined
  return { path, summary }
}

/**
 * The folded preview suffix for a read_image card: ` — <summary>` (e.g.
 * `PNG image · 800x600 px`), empty otherwise. The folded row never dumps
 * the raw envelope (the read-card no-XML rule).
 * @param result - the tool result text.
 * @returns the summary suffix, or '' when the result is not an image
 * envelope.
 */
export function imageFoldedPreview(result: string): string {
  const envelope = parseImageEnvelope(result)
  return envelope === undefined ? '' : ` — ${firstLine(envelope.summary)}`
}

/**
 * The folded preview suffix for a read card: `— {N} lines` when the envelope
 * reports a total (or a line count), empty otherwise. A merged group card
 * (multiple envelopes) yields nothing — its head already carries "N files".
 */
export function readFoldedPreview(result: string): string {
  const envelopes = parseReadEnvelopes(result)
  if (envelopes.length !== 1) return ''
  const envelope = envelopes[0] as ReadEnvelope
  const total = envelope.totalLines ?? (envelope.lines.length > 0 ? envelope.lines.length : undefined)
  return total === undefined ? '' : ` — ${total} lines`
}

/**
 * The Web row-model header for one tool card: title = tool-owned title or the
 * variant design title; summary = SUMMARY_KEYS-derived args summary relativized
 * to the workspace root. Unknown variants carry the tool name alongside the
 * summary (the Web's `toolName · base` rule), with the separator dropped when
 * there is no summary text. Slash-command names render without their slash.
 * @param name - the tool name.
 * @param argsRaw - the raw arguments JSON string ('' when absent).
 * @param cwd - workspace root for relativization; optional.
 */
export function toolCardHeader(name: string, argsRaw: string, cwd?: string): ToolCardHeader {
  // Action cards use a shape-level semantic title/identity instead of the
  // generic first-string rule (`agent_id`/`sessionId` is identity, not the
  // payload). Invalid or unknown shapes deliberately keep the old fallback.
  const action = compactToolPresentation(name, argsRaw)
  if (action !== undefined) return { title: action.title, summary: action.summary ?? '' }

  const variant = classifyTool(name)
  // `schedule_edit`'s delete action names the delete; every other Schedule
  // name keeps its fixed fallback title from TOOL_TITLES.
  const toolTitle = scheduleEditFallbackTitle(name, argsRaw)
    ?? (Object.prototype.hasOwnProperty.call(TOOL_TITLES, name) ? TOOL_TITLES[name] : undefined)
    ?? (Object.prototype.hasOwnProperty.call(TUI_TOOL_TITLES, name) ? TUI_TOOL_TITLES[name] : undefined)
  // Tool-specific summaries replace the args-derived base before the
  // generic derivation (Web TodoRow parity: `todo_write` reads
  // `2/3 done` instead of a raw args dump).
  const toolSummary = summarizeToolArgs(name, argsRaw, cwd)
  const base = argsRaw === '' ? '' : toolSummary ?? relativizeToCwd(deriveSummary(name, argsRaw), cwd)
  const summary = variant === 'others' && toolTitle === undefined
    ? base === '' ? '' : name + ' · ' + base
    : base
  const title = toolTitle ?? (name.startsWith('/') ? name.slice(1) : VARIANT_TITLES[variant])
  return { title, summary }
}

/** The completed-result input handed to ToolPresenter.result. */
export interface ToolResultInput {
  /** The final model-facing content blocks. */
  content: readonly ContentBlock[]
  /** Whether the call failed. */
  isError: boolean
  /** The tool-private presentation payload, when the tool attached one. */
  meta?: JsonValue
}

/**
 * The presentation bridge the render layer consults: tool-owned render
 * intents (presentCall/presentResult), or undefined for the generic card.
 * Wired by the runner to the live tool registry; pure and replay-safe.
 */
export interface ToolPresenter {
  /** The pending-call view for one tool call, or undefined. */
  call(name: string, argsRaw: string): ToolCallView | undefined
  /** The completed-call view for one tool result, or undefined. */
  result(name: string, argsRaw: string, result: ToolResultInput): ToolResultView | undefined
  /**
   * Whether `call()` returns a view the REGISTERED tool author declared
   * (`presentCall`), or one the bridge DERIVED from the tool name and the raw
   * arguments.
   *
   * The distinction is a PROVENANCE fact, not a quality judgement: a derived
   * view repeats the name-keyed guess the bridge already makes for its own
   * rendering, so it proves nothing about what the string IS. The Host
   * bridge answers `true` (its views come from the scoped registry); the
   * Client-derived bridge answers `false` (it never consults a registry, and a
   * plugin may shadow a built-in name).
   *
   * Absent means `false`: an unstated provenance is not a provenance.
   */
  readonly callViewIsToolAuthored?: boolean
}

/**
 * Render a completed web retrieval as display lines (Web WebBlock parity):
 * a `search` shows the provider answer and the source list (title — url,
 * snippet under each), a `fetch` shows the URL and HTTP status. Truncation
 * is marked in the same place the Web marks it: under the list/status.
 * Colors are the caller's (the render layer owns the palette).
 * @param view - the web result view from presentResult.
 * @returns the display lines; empty when the view carries nothing to show.
 */
export function webCardLines(view: WebSearchResultView | WebFetchResultView): string[] {
  if (view.kind === 'search') {
    const lines: string[] = []
    if (view.answer !== undefined && view.answer !== '') lines.push(view.answer)
    for (const source of view.sources) {
      const head = source.title === undefined || source.title === ''
        ? source.url
        : `${source.title} — ${source.url}`
      lines.push(`• ${head}`)
      if (source.snippet !== undefined && source.snippet !== '') lines.push(`  ${source.snippet}`)
    }
    if (view.truncated) lines.push('… truncated — more sources omitted')
    return lines
  }
  const lines = [`${view.url} — HTTP ${view.statusCode}`]
  if (view.truncated) lines.push('… truncated — content capped')
  return lines
}

/**
 * Render a generic card's rawInput as display lines, structured per tool
 * where the payload has a natural one-line shape (web TodoRow parity for
 * `todo_write`, a session/terminal target line for the rest). Unknown
 * object payloads fall back to pretty JSON — the same fallback the Web's
 * generic body uses. A string rawInput renders verbatim.
 * @param name - the tool name.
 * @param rawInput - the presenter's salient raw input.
 * @returns the display lines.
 */
/** Checklist display lines for a todo list: `●` in progress, `○` pending,
 * `✓` completed (Web TodoRow parity). Malformed items are skipped. */
function todoChecklistLines(todos: readonly unknown[]): string[] {
  const lines: string[] = []
  for (const todo of todos) {
    if (typeof todo !== 'object' || todo === null) continue
    const item = todo as Record<string, unknown>
    const content = typeof item.content === 'string' ? item.content : String(item.content ?? '')
    const mark = item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '●' : '○'
    lines.push(`${mark} ${content}`)
  }
  return lines
}

export function genericRawInputLines(name: string, rawInput: unknown): string[] {
  if (typeof rawInput === 'string') return rawInput === '' ? [] : [rawInput]
  if (typeof rawInput !== 'object' || rawInput === null) {
    return rawInput === undefined ? [] : [String(rawInput)]
  }
  // The todo_write presenter ships the todos ARRAY itself (`rawInput:
  // args.todos`); a wrapped `{ todos }` object is accepted defensively.
  if (name === 'todo_write' && Array.isArray(rawInput)) return todoChecklistLines(rawInput)
  const args = rawInput as Record<string, unknown>
  if (name === 'todo_write') {
    const todos = args.todos
    if (Array.isArray(todos)) return todoChecklistLines(todos)
  }
  if ((name === 'terminal_read' || name === 'terminal_signal' || name === 'terminal_send' || name === 'terminal_close') && typeof args.sessionId === 'string') {
    const line = `session ${args.sessionId}`
    return name === 'terminal_send' && typeof args.text === 'string' ? [`${line}: ${args.text}`] : [line]
  }
  if (name === 'terminal_close') return []
  if (name === 'terminal_open') {
    const parts: string[] = []
    if (typeof args.type === 'string' && args.type !== '') parts.push(`type ${args.type}`)
    if (typeof args.name === 'string' && args.name !== '') parts.push(`name ${args.name}`)
    if (typeof args.cwd === 'string' && args.cwd !== '') parts.push(`cwd ${args.cwd}`)
    return parts.length === 0 ? [] : [parts.join(' · ')]
  }
  if (name === 'terminal_list' || name === 'user_terminal_list') return []
  if (name === 'user_terminal_read') {
    if (typeof args.id !== 'string' || args.id === '') return []
    const lines = args.lines
    const count = typeof lines === 'number' && Number.isSafeInteger(lines) && lines > 0 ? ` (${lines} lines)` : ''
    return [`terminal ${args.id}${count}`]
  }
  if (
    (name === 'session_event_trace' || name === 'session_event_read' || name === 'session_trace')
    && (args.seq !== undefined || args.session_id !== undefined)
  ) {
    const parts: string[] = []
    if (args.session_id !== undefined) parts.push(String(args.session_id))
    if (args.seq !== undefined) parts.push(`seq ${String(args.seq)}`)
    return [parts.join(' · ')]
  }
  return JSON.stringify(rawInput, null, 2).split('\n')
}

/**
 * Flatten a settled result's content blocks to display lines, with the Web's
 * `resultText` semantics: text blocks verbatim, known file blocks as a
 * metadata-only row, images as a compact placeholder, and unknown finalized
 * blocks as an explicit bounded fallback. Empty content on a failed call
 * falls back to the structured error's `name: code` line.
 * @param blocks - the result content blocks.
 * @param error - the structured error, when the call failed.
 * @returns the display lines (may be empty).
 */
export function resultTextLines(blocks: readonly ContentBlock[], error?: { name: string; code: string }): string[] {
  const lines: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') lines.push(...block.text.split('\n'))
    // An image block carries base64 payload: never dump it into the
    // transcript as pretty JSON (read_image cards render their envelope
    // summary instead).
    else if (block.type === 'image') lines.push('[image]')
    else if (block.type === 'file') lines.push(fileAttachmentSummary(block.attachment))
    else if (block.type === 'reasoning' || block.type === 'tool-call') {
      // Preserve the existing raw projection for known process blocks; their
      // dedicated transcript surfaces own ordinary rendering.
      lines.push(JSON.stringify(block, null, 2))
    } else lines.push(finalizedBlockFallbackText(block))
  }
  if (lines.length === 0 && error !== undefined) lines.push(`${error.name}: ${error.code}`)
  return lines
}

/** One normalized answer entry, shared by the summary and the display lines
 * so the count always matches the rendered rows (the review-fix-loop P2
 * finding: malformed entries must not be counted but skipped from lines). */
interface NormalizedAnswerEntry {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom: string
}

/**
 * Parse and normalize the tool's `{"answers":[…]}` render text. A
 * malformed entry (non-object) invalidates the WHOLE text — the Web's
 * `answeredSummary` checks `answers.every(isAnswer)` the same way, and a
 * half-valid set would make the count and the rendered rows disagree.
 * Non-string `selected` members are dropped; missing id/custom normalize
 * to empty.
 * @param text - the settled result text.
 * @returns the normalized entries, or undefined when unparseable/malformed.
 */
function parseAnswerEntries(text: string): NormalizedAnswerEntry[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const answers = (parsed as { answers?: unknown }).answers
  if (!Array.isArray(answers)) return undefined
  if (!answers.every(entry => typeof entry === 'object' && entry !== null)) return undefined
  return answers.map(entry => {
    const candidate = entry as { id?: unknown; selected?: unknown; custom?: unknown }
    return {
      id: typeof candidate.id === 'string' ? candidate.id : '',
      selected: Array.isArray(candidate.selected)
        ? candidate.selected.filter((item): item is string => typeof item === 'string')
        : [],
      custom: typeof candidate.custom === 'string' ? candidate.custom : '',
    }
  })
}

/**
 * The answered-count summary for a settled `ask_user_question` result
 * (Web AskQuestionRow parity): parses the tool's `{"answers":[…]}` render
 * text and counts the entries that actually carry an answer — a non-empty
 * `selected` list or a non-empty `custom` string (a skipped question has
 * neither and stays out of the count). Returns `N/M answered`, or undefined
 * when the text is not the expected answer JSON (the caller then falls back
 * to the generic presentation instead of inventing a count).
 * @param text - the settled result text.
 * @returns the answered-count summary, or undefined when unparseable.
 */
export function askAnswersSummary(text: string): string | undefined {
  const entries = parseAnswerEntries(text)
  if (entries === undefined) return undefined
  const answered = entries.filter(entry => entry.selected.length > 0 || entry.custom !== '').length
  return `${answered}/${entries.length} answered`
}

/** One display line of a settled `ask_user_question` result, pre-colored. */
export interface AskAnswerLine {
  /** The rendered line: `● <id> → <answers>` or `○ <id> — skipped`. */
  readonly text: string
  /** Whether the question was skipped (dimmed rendering). */
  readonly skipped: boolean
}

/**
 * The per-question display lines for a settled `ask_user_question` result
 * (the expanded card's body, complementing {@link askAnswersSummary}'s
 * count). Parses the tool's `{"answers":[…]}` render text and renders one
 * line per entry: `● <id> → <selected, custom>` for an answered question,
 * `○ <id> — skipped` when neither is present. Shares the normalization with
 * {@link askAnswersSummary}, so the rendered rows and the count always
 * agree; an unparseable/malformed text returns undefined.
 * @param text - the settled result text.
 * @returns the display lines, or undefined when unparseable/malformed.
 */
export function askAnswersLines(text: string): AskAnswerLine[] | undefined {
  const entries = parseAnswerEntries(text)
  if (entries === undefined) return undefined
  return entries.map(entry => {
    const answers = entry.custom !== '' ? [...entry.selected, entry.custom] : entry.selected
    if (answers.length > 0) return { text: `● ${entry.id} → ${answers.join(', ')}`, skipped: false }
    return { text: `○ ${entry.id} — skipped`, skipped: true }
  })
}

/** The parsed `{"goal":…}` result shape the three goal tools share. */
interface GoalResultValue {
  readonly goal: null | {
    readonly id?: unknown
    readonly revision?: unknown
    readonly objective?: unknown
    readonly phase?: unknown
    readonly roundsStarted?: unknown
    readonly maxGoalRounds?: unknown
    readonly blockedReason?: { code?: unknown; message?: unknown }
  }
  readonly activation?: unknown
}

/** Parse a settled goal-tool result text, or undefined when it is not the
 * expected `{"goal":…}` JSON (the caller then falls back to the generic
 * presentation). */
function parseGoalResult(text: string): GoalResultValue | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const value = parsed as Record<string, unknown>
  if (value.goal === null) return { goal: null }
  if (typeof value.goal !== 'object' || value.goal === null) return undefined
  const goal = value.goal as Record<string, unknown>
  const blocked = typeof goal.blockedReason === 'object' && goal.blockedReason !== null
    ? goal.blockedReason as Record<string, unknown>
    : undefined
  return {
    goal: {
      ...typeof goal.id === 'string' ? { id: goal.id } : {},
      ...typeof goal.revision === 'number' ? { revision: goal.revision } : {},
      ...typeof goal.objective === 'string' ? { objective: goal.objective } : {},
      ...typeof goal.phase === 'string' ? { phase: goal.phase } : {},
      ...typeof goal.roundsStarted === 'number' ? { roundsStarted: goal.roundsStarted } : {},
      ...typeof goal.maxGoalRounds === 'number' ? { maxGoalRounds: goal.maxGoalRounds } : {},
      ...(blocked !== undefined)
        ? {
          blockedReason: {
            ...typeof blocked.code === 'string' ? { code: blocked.code } : {},
            ...typeof blocked.message === 'string' ? { message: blocked.message } : {},
          },
        }
        : {},
    },
    ...typeof value.activation === 'string' ? { activation: value.activation } : {},
  }
}

/**
 * The one-line folded summary for a settled goal-tool result: `phase … ·
 * revision N · N/M rounds`, or `no goal set` for `{"goal":null}`.
 * Returns undefined when the text is not the expected result JSON (the
 * caller then falls back to the generic preview instead of inventing one).
 * @param text - the settled result text.
 */
export function goalResultSummary(text: string): string | undefined {
  const value = parseGoalResult(text)
  if (value === undefined) return undefined
  const goal = value.goal
  if (goal === null) return 'no goal set'
  const parts: string[] = []
  if (goal.phase !== undefined) parts.push(`phase ${goal.phase}`)
  if (goal.revision !== undefined) parts.push(`revision ${goal.revision}`)
  if (goal.roundsStarted !== undefined) {
    parts.push(goal.maxGoalRounds === undefined
      ? `${goal.roundsStarted} rounds`
      : `${goal.roundsStarted}/${goal.maxGoalRounds} rounds`)
  }
  return parts.length === 0 ? 'goal' : parts.join(' · ')
}

/**
 * The expanded-card display lines for a settled goal-tool result: one field
 * per line (`● objective: …`, `● phase: … · revision N`, `● rounds: N/M`,
 * `● activation: …`, `● blocked: code — message`), or a single `no goal
 * set` line for `{"goal":null}`. Returns undefined when the text is not the
 * expected result JSON (the caller falls back to the generic presentation).
 * @param text - the settled result text.
 */
export function goalResultLines(text: string): string[] | undefined {
  const value = parseGoalResult(text)
  if (value === undefined) return undefined
  const goal = value.goal
  if (goal === null) return ['no goal set']
  const lines: string[] = []
  if (goal.objective !== undefined && goal.objective !== '') {
    lines.push(`● objective: ${goal.objective}`)
  }
  const identity: string[] = []
  if (typeof goal.phase === 'string' && goal.phase !== '') identity.push(goal.phase)
  if (goal.revision !== undefined) identity.push(`revision ${goal.revision}`)
  if (identity.length > 0) lines.push(`● ${identity.join(' · ')}`)
  if (goal.roundsStarted !== undefined) {
    lines.push(goal.maxGoalRounds === undefined
      ? `● rounds: ${goal.roundsStarted}`
      : `● rounds: ${goal.roundsStarted}/${goal.maxGoalRounds}`)
  }
  const blocked = goal.blockedReason
  if (blocked !== undefined && (blocked.code !== undefined || blocked.message !== undefined)) {
    const detail = [blocked.code, blocked.message]
      .filter((part): part is string => typeof part === 'string' && part !== '')
      .join(' — ')
    lines.push(`● blocked: ${detail}`)
  }
  if (value.activation !== undefined) lines.push(`● activation: ${value.activation}`)
  return lines
}

/**
 * The folded-card call preview for tools whose args carry a one-line
 * identity (Web TodoRow/WebRow folded parity): `todo_write` summarizes
 * `done/total` plus the first active item, `web_search`/`web_fetch` show
 * the query/URL. Empty for every other tool (their folded row keeps the
 * header + result preview).
 * @param name - the tool name.
 * @param argsRaw - the raw arguments JSON.
 * @returns the preview line, or '' when the tool has none.
 */
export function foldedCallPreview(name: string, argsRaw: string): string {
  const parsed = parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null) return ''
  const args = parsed as Record<string, unknown>
  if (name === 'todo_write') {
    // The header already carries the tool-specific count; the folded row
    // only repeats it when the header lacks one (defensive: same derivation).
    const summary = summarizeToolArgs(name, argsRaw)
    return summary === undefined ? '' : ` — ${summary}`
  }
  if (name === 'web_search') {
    const queries = Array.isArray(args.queries) && args.queries.every(query => typeof query === 'string')
      ? args.queries.filter(query => query !== '').map(query => firstLine(query)).join(', ')
      : undefined
    const query = typeof args.query === 'string' && args.query !== '' ? firstLine(args.query) : undefined
    const text = queries !== undefined && queries !== '' ? queries : query
    return text === undefined ? '' : ` — ${text}`
  }
  if (name === 'web_fetch') {
    const url = args.url
    return typeof url === 'string' && url !== '' ? ` — ${firstLine(url)}` : ''
  }
  if (name === 'skill') {
    const skill = args.name
    return typeof skill === 'string' && skill !== '' ? ` — ${firstLine(skill)}` : ''
  }
  return ''
}

/**
 * The Focus compact Tool line for one raw tool call: presenter-first,
 * static fallback second (plan §9.1/§9.4). The tool-owned presentCall
 * view wins when the live registry has one; otherwise the Web row-model
 * header (toolCardHeader) renders the same semantic. The fold stores the
 * RAW call facts — this helper is the ONLY place the compact line is
 * formatted, so the TranscriptFolder never bakes presentation strings.
 * @param tool - the raw call facts (name + raw arguments JSON).
 * @param options - the live presenter bridge and the workspace root for
 *   path relativization (both optional — replay degrades to the fallback).
 * @returns the one-line display, e.g. `Load skill session-review`,
 *   `Read src/index.ts`, `vendor_probe cache-01`.
 */
export function focusToolDisplay(
  tool: { name: string; args: string },
  options: { presenter?: ToolPresenter; cwd?: string } = {},
): string {
  const owned = options.presenter?.call(tool.name, tool.args)
  if (owned !== undefined) return formatOwnedCallForCompactFocus(tool.name, owned)
  return focusToolFallbackDisplay(tool.name, tool.args, options.cwd)
}

/** The compact line from a tool-owned presentCall view. The official shell
 * presenters split the COMMAND (`title` / `rawInput`) from the human
 * `description` that is "shown in the UI"; the Focus Tool slot is a
 * description surface, so it prefers that description and never re-derives
 * the command from args. Because a description alone loses the tool's
 * identity, the two description-backed paths (foreground terminal and
 * background generic execute) prefix it with the human-facing tool title —
 * `Bash · Show working tree status`. Every other path keeps the previous
 * title / rawInput behavior, and the terminal title's FULL command still
 * renders in the expanded tool card — the compact row is exactly ONE
 * physical framebuffer row, so only a first logical line may surface here. */
function formatOwnedCallForCompactFocus(name: string, view: ToolCallView): string {
  if (view.card === 'terminal') {
    // Foreground shell: description above the card, command as the title.
    const description = firstLine((view.description ?? '').replace(/\r\n|\r/g, '\n')).trim()
    if (description !== '') return `${compactFocusToolIdentity(name)} · ${description}`
    return firstLine(view.title.replace(/\r\n|\r/g, '\n'))
  }
  if (view.card === 'diff') return firstLine(view.title.replace(/\r\n|\r/g, '\n'))
  // Generic execute (background shell): the description rides in the
  // presenter's content text while the rawInput is the command.
  if (view.kind === 'execute') {
    const description = firstContentText(view)
    if (description !== undefined) return `${compactFocusToolIdentity(name)} · ${description}`
  }
  const raw = typeof view.rawInput === 'string' ? view.rawInput.trim() : undefined
  if (raw === undefined || raw === '') return view.title
  return view.title.endsWith(raw) ? view.title : `${view.title} ${firstLine(raw)}`
}

/** The human-facing tool identity for a description-backed compact row.
 * Reuses the formal title mapping; a name it resolves only to the generic
 * `Tool`/`tool` keeps its raw name so a custom tool is never flattened to a
 * meaningless `Tool · description` (same unknown-tool identity principle as
 * the static fallback). */
function compactFocusToolIdentity(name: string): string {
  const title = toolTitle(name)
  return title === 'Tool' || title === 'tool' ? name : title
}

/** The first meaningful text block of a call view's content as one logical
 * line — the official Bash background presenter puts its human description
 * in `content[0]`. Undefined when no non-blank text block exists. */
function firstContentText(view: { content?: ContentBlock[] }): string | undefined {
  for (const block of view.content ?? []) {
    if (block.type !== 'text') continue
    const line = firstLine(block.text.replace(/\r\n|\r/g, '\n')).trim()
    if (line !== '') return line
  }
  return undefined
}

/** The compact line from the static Web row-model header (replay /
 * registry-unavailable fallback). An unknown tool's header title is the
 * generic "Tool call" — the compact line names the actual tool instead
 * (plan §9.3: an unknown custom tool is still a Tool). */
function focusToolFallbackDisplay(name: string, argsRaw: string, cwd?: string): string {
  const action = compactToolPresentation(name, argsRaw)
  if (action !== undefined) {
    const identity = action.summary === undefined ? action.title : `${action.title} ${action.summary}`
    const payload = action.payload === undefined || action.payload === '' ? '' : ` · ${firstLine(action.payload)}`
    return `${identity}${payload}`
  }

  const header = toolCardHeader(name, argsRaw, cwd)
  const known = classifyTool(name) !== 'others'
    || Object.prototype.hasOwnProperty.call(TOOL_TITLES, name)
    || Object.prototype.hasOwnProperty.call(TUI_TOOL_TITLES, name)
  if (!known) {
    // The others-summary already leads with the raw name (`vendor_probe ·
    // cache-01`); drop the generic title and the separator.
    return header.summary === '' ? name : header.summary.replace(' · ', ' ')
  }
  return header.summary === '' ? header.title : `${header.title} ${header.summary}`
}

/**
 * The tool-definition surface a presenter needs (presentCall/presentResult).
 * Structural, so the runner can hand over a registry read without importing
 * the full ToolDefinition type graph.
 */
export interface ToolDefinitionLike {
  presentCall?(args: unknown): ToolCallView | undefined
  presentResult?(args: unknown, result: ToolResult): ToolResultView | undefined
}

/**
 * Build the presentation bridge over a tool-definition lookup (the runner
 * passes a scoped registry read, e.g. `ctx.get('tools')?.get(name, scope)`).
 * Mirrors the host apiproxy's presenter invocations: args are JSON-parsed and
 * the callbacks are guarded so a throwing tool presenter degrades to the
 * generic card. An absent registry yields no views, so the cards fall back to
 * the generic presentation instead of failing.
 * @param get - resolve one tool definition by name (scope already applied).
 */
export function toolPresenterFrom(get: (name: string) => ToolDefinitionLike | undefined): ToolPresenter {
  return {
    // Every view this bridge returns comes from the REGISTERED definition the
    // scoped lookup resolved, so it is tool-authored by construction.
    callViewIsToolAuthored: true,
    call(name, argsRaw) {
      const definition = get(name)
      if (definition?.presentCall === undefined) return undefined
      const parsed = parseArgs(argsRaw)
      if (parsed === undefined) return undefined
      try {
        return definition.presentCall(parsed)
      } catch {
        return undefined
      }
    },
    result(name, argsRaw, result) {
      const definition = get(name)
      if (definition?.presentResult === undefined) return undefined
      const parsed = parseArgs(argsRaw)
      if (parsed === undefined) return undefined
      try {
        return definition.presentResult(parsed, {
          content: [...result.content],
          isError: result.isError,
          ...result.meta === undefined ? {} : { meta: result.meta },
        })
      } catch {
        return undefined
      }
    },
  }
}
/**
 * Subagent-family tool names whose call args may carry an explicit
 * model/provider override. Matched by REGISTERED name; unknown names are
 * ignored so third-party subagent-like tools keep their default rendering.
 */
const SUBAGENT_TOOL_NAMES = new Set([
  'subagent',
  'subagent_route',
  'subagent_router',
  'subagent_fork',
])

/**
 * Extract the model · provider display line for a subagent-family tool call.
 *
 * COMPATIBILITY CONTRACT: the line renders ONLY when the call args actually
 * carry a model/provider — the top-level `model`/`provider` shape
 * (subagent_route / subagent_router) or the `agentOptions.model/provider`
 * shape. Every other call returns `undefined` and the card renders exactly
 * as before; unknown tool names and unparseable args are ignored. The
 * official `subagent` tool's model lives in deployment config (never in
 * the call args), so it naturally renders nothing.
 * @param name - the tool's registered name.
 * @param argsRaw - the raw tool-call arguments JSON ('' or malformed → none).
 * @returns `model · provider` (either part alone when only one is present),
 *   or undefined when the call carries no model/provider.
 */
export function subagentModelDisplay(name: string, argsRaw: string): string | undefined {
  if (!SUBAGENT_TOOL_NAMES.has(name)) return undefined
  const parsed = parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const args = parsed as Record<string, unknown>
  const opts = typeof args.agentOptions === 'object' && args.agentOptions !== null
    ? args.agentOptions as Record<string, unknown>
    : undefined
  const model = typeof args.model === 'string' && args.model !== ''
    ? args.model
    : typeof opts?.model === 'string' && opts.model !== ''
      ? opts.model
      : undefined
  const provider = typeof args.provider === 'string' && args.provider !== ''
    ? args.provider
    : typeof opts?.provider === 'string' && opts.provider !== ''
      ? opts.provider
      : undefined
  const parts = [model, provider].filter((part): part is string => part !== undefined)
  return parts.length === 0 ? undefined : parts.join(' · ')
}
