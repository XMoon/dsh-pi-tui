/**
 * Supporting presenter-unit tests (no L1–L6 level) for the Client-derived tool
 * presenter (M3-4 PR4 §5):
 * diff cards from raw edit/write args, terminal cards from bash/pwsh args,
 * bounded patch cards, the undefined-for-everything-else contract (the
 * existing Client generic/read-envelope fallbacks stay authoritative), the
 * name-scoped dsh-web-aligned result-card recognition (read/write/generic
 * applied diff), and the negative lock — the module never touches a Host tool
 * registry or a presenter callback.
 * @module @xmoon76/dsh-pi-tui/tool-presentation-client.test
 */

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { createClientToolPresenter } from '../../src/tui/transcript/client-tool-presenter.ts'
import { toolTargetKind } from '../../src/tui/transcript/tool-target-semantics.ts'
import {
  classifyTool,
  compactToolPresentation,
  foldedCallPreview,
  genericRawInputLines,
  parseCallPreview,
  toolCardHeader,
  toolPresenterFrom,
} from '../../src/tui/transcript/tool-presentation.ts'

const presenter = createClientToolPresenter()

// Scope: the helpers exported by tool-presentation.ts. The production
// `createClientToolPresenter` lives outside Track 5's exclusive production
// files and still parses separately; that residual is recorded in the PR.
test('tool-presentation helpers reuse one JSON.parse of argsRaw per card', () => {
  const argsRaw = JSON.stringify({ command: 'echo hi', description: 'Run echo', workdir: '/ws' })
  const parse = vi.spyOn(JSON, 'parse')
  try {
    const owned = toolPresenterFrom(() => ({
      presentCall(args) {
        assert.equal((args as { command: string }).command, 'echo hi')
        return { card: 'terminal', title: 'Bash' }
      },
    }))
    assert.deepEqual(toolCardHeader('bash', argsRaw, '/ws'), { title: 'Bash', summary: 'Run echo' })
    assert.equal(compactToolPresentation('bash', argsRaw), undefined)
    assert.deepEqual(parseCallPreview('bash', argsRaw), { kind: 'bash', command: 'echo hi', workdir: '/ws' })
    assert.equal(foldedCallPreview('bash', argsRaw), '')
    assert.ok(owned.call('bash', argsRaw))
    const parsedSameRaw = parse.mock.calls.filter(call => call[0] === argsRaw).length
    assert.equal(parsedSameRaw, 1, 'all helpers of one card share the single parsed args value')
  } finally {
    parse.mockRestore()
  }
})

test('static tool classification maps both official program tools to the code variant', () => {
  assert.equal(classifyTool('run_code'), 'code')
  assert.equal(classifyTool('cua_run_code'), 'code')
  assert.equal(classifyTool('read'), 'read')
  assert.equal(classifyTool('cua'), 'others')
})

/** One read envelope, in the shape the fs read tool writes into its result. */
const READ_ENVELOPE = '<path>src/a.ts</path>\n<type>file</type>\n<content>\n1: a\n</content>'

test('edit: a diff card derived from the call arguments (old/new strings)', () => {
  const view = presenter.call('edit', JSON.stringify({ path: 'src/a.ts', old_string: 'before', new_string: 'after' }))
  assert.deepEqual(view, {
    card: 'diff',
    title: 'Edit src/a.ts',
    diffs: [{ path: 'src/a.ts', oldText: 'before', newText: 'after' }],
    locations: [{ path: 'src/a.ts' }],
  })
})

test('write: a create/overwrite diff has oldText null (the Host contract distinction)', () => {
  const view = presenter.call('write', JSON.stringify({ path: 'new.txt', content: 'body' }))
  assert.ok(view !== undefined && view.card === 'diff')
  assert.equal(view.diffs[0]!.oldText, null)
  assert.equal(view.diffs[0]!.newText, 'body')
})

test('bash: a terminal card from the command arguments', () => {
  const view = presenter.call('bash', JSON.stringify({ command: 'pnpm test', description: 'run the suite', cwd: '/repo' }))
  assert.deepEqual(view, {
    card: 'terminal',
    title: 'pnpm test',
    description: 'run the suite',
    cwd: '/repo',
  })
})

test('pwsh: a terminal card without optional members when absent', () => {
  const view = presenter.call('pwsh', JSON.stringify({ command: 'Get-ChildItem' }))
  assert.deepEqual(view, { card: 'terminal', title: 'Get-ChildItem' })
})

test('apply_patch: the input contract projects all touched files and diffs', () => {
  const input = [
    '*** Begin Patch',
    '*** Add File: src/new.ts',
    '+export const fresh = true',
    '*** Update File: src/a.ts',
    '@@',
    '-old',
    '+new',
    '*** Delete File: src/old.ts',
    '*** Update File: src/b.ts',
    '*** Move to: src/c.ts',
    '@@',
    '-before',
    '+after',
    '*** End Patch',
  ].join('\n')
  const view = presenter.call('apply_patch', JSON.stringify({ input }))
  assert.ok(view !== undefined && view.card === 'diff')
  assert.equal(view.title, 'Apply patch (5 files)')
  assert.deepEqual(view.diffs, [
    { path: 'src/new.ts', oldText: null, newText: 'export const fresh = true\n' },
    { path: 'src/a.ts', oldText: 'old', newText: 'new' },
    { path: 'src/b.ts', oldText: 'before', newText: 'after' },
  ])
  assert.deepEqual(view.locations, ['src/new.ts', 'src/a.ts', 'src/old.ts', 'src/b.ts', 'src/c.ts'].map(path => ({ path })))
  assert.deepEqual(
    presenter.call('apply_patch', JSON.stringify({ input: '*** Begin Patch\n*** Delete File: src/old.ts\n*** End Patch' })),
    { card: 'diff', title: 'Apply patch (1 file)', diffs: [], locations: [{ path: 'src/old.ts' }] },
  )
  assert.equal(presenter.call('apply_patch', JSON.stringify({ patch: '--- a/src/a.ts\n+++ b/src/a.ts\n' })), undefined)
  assert.equal(presenter.call('apply_patch', JSON.stringify({ input: 'not a patch' })), undefined)
  const multiHunk = [
    '*** Begin Patch',
    '*** Update File: src/a.ts',
    '*** Move to: src/b.ts',
    '@@ hunk',
    '-old',
    '+new',
    ' context',
    '@@',
    ' last',
    '+tail',
    '*** End of File',
    '*** End Patch',
  ].join('\n')
  const multiView = presenter.call('apply_patch', JSON.stringify({ input: multiHunk }))
  assert.ok(multiView !== undefined && multiView.card === 'diff')
  assert.equal(multiView.title, 'Apply patch (2 files)')
  assert.deepEqual(multiView.diffs, [{ path: 'src/a.ts', oldText: 'old\ncontext\nlast', newText: 'new\ncontext\nlast\ntail' }])
  assert.deepEqual(multiView.locations, [{ path: 'src/a.ts' }, { path: 'src/b.ts' }])
  for (const invalid of [
    '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch',
    '*** Begin Patch\n*** Add File: src/a.ts\n+unterminated',
    '*** Begin Patch\n*** Update File: src/a.ts\n@@\nbad line\n*** End Patch',
  ]) {
    assert.equal(presenter.call('apply_patch', JSON.stringify({ input: invalid })), undefined, invalid)
  }
  const heredoc = `<<EOF\n${'*** Begin Patch\n*** Add File: src/h.ts\n+hello\n*** End Patch'}\nEOF`
  const heredocView = presenter.call('apply_patch', JSON.stringify({ input: heredoc }))
  assert.ok(heredocView !== undefined && heredocView.card === 'diff')
  assert.deepEqual(heredocView.diffs, [{ path: 'src/h.ts', oldText: null, newText: 'hello\n' }])
  assert.deepEqual(presenter.call('apply_patch', JSON.stringify({ input: '*** Begin Patch\n*** End Patch' })), {
    card: 'diff', title: 'Apply patch (0 files)', diffs: [], locations: [],
  })
  const nelInput = '\u0085 \n *** Begin Patch \t\n *** Add File: src/n.ts \t\n+hello\n *** End Patch\u0085'
  assert.deepEqual(presenter.call('apply_patch', JSON.stringify({ input: nelInput })), {
    card: 'diff', title: 'Apply patch (1 file)',
    diffs: [{ path: 'src/n.ts', oldText: null, newText: 'hello\n' }],
    locations: [{ path: 'src/n.ts' }],
  })
  const nelUpdate = [
    '*** Begin Patch',
    '*** Update File: src/a.ts\u0085',
    '*** Move to: src/b.ts\u0085',
    '@@',
    '-old',
    '+new',
    '*** End of File\u0085',
    '*** End Patch',
  ].join('\n')
  const nelUpdateView = presenter.call('apply_patch', JSON.stringify({ input: nelUpdate }))
  assert.ok(nelUpdateView !== undefined && nelUpdateView.card === 'diff')
  assert.equal(nelUpdateView.title, 'Apply patch (2 files)')
  assert.deepEqual(nelUpdateView.diffs, [{ path: 'src/a.ts', oldText: 'old', newText: 'new' }])
  assert.deepEqual(nelUpdateView.locations, [{ path: 'src/a.ts' }, { path: 'src/b.ts' }])
  for (const bom of [
    '\uFEFF*** Begin Patch\n*** Add File: src/a.ts\n+x\n*** End Patch',
    '*** Begin Patch\n*** Add File: src/a.ts\n+x\n*** End Patch\uFEFF',
  ]) {
    assert.equal(presenter.call('apply_patch', JSON.stringify({ input: bom })), undefined)
  }
})

test('apply_patch result: meta diffs render and stopped is titled only for the real flag', () => {
  const diffs = [{ path: 'src/a.ts', oldText: 'old', newText: 'new' }]
  const args = JSON.stringify({ input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch' })
  const result = (name: string, meta: unknown, isError = false) => presenter.result(name, args, {
    content: [{ type: 'text', text: 'raw' }], isError, meta: meta as never,
  })
  assert.deepEqual(result('apply_patch', { diffs, stopped: true }), { card: 'diff', title: 'Apply patch (stopped)', diffs })
  assert.deepEqual(result('apply_patch', { diffs, stopped: false }), { card: 'diff', diffs })
  assert.deepEqual(result('apply_patch', { diffs, stopped: 'true' }), { card: 'diff', diffs })
  assert.deepEqual(result('third_party_probe', { diffs, stopped: true }), { card: 'diff', diffs })
  assert.equal(result('apply_patch', { diffs, stopped: true }, true), undefined)
})

test('apply_patch: long whitespace runs stay linear and faithful', () => {
  const content = `${' '.repeat(32_000)}x\t `
  const input = [
    '*** Begin Patch',
    '*** Add File: a',
    `+${content}`,
    '*** Update File: b',
    `-${content}`,
    `+${content}y`,
    '*** End Patch',
  ].join('\n')
  const started = performance.now()
  const view = presenter.call('apply_patch', JSON.stringify({ input }))
  assert.ok(performance.now() - started < 500, 'long whitespace runs must not trigger quadratic trimming')
  assert.ok(view !== undefined && view.card === 'diff')
  assert.equal(view.title, 'Apply patch (2 files)')
  assert.deepEqual(view.diffs, [
    { path: 'a', oldText: null, newText: `${content}\n` },
    { path: 'b', oldText: content, newText: `${content}y` },
  ])
})

test('web_search and web_fetch project structured meta cards and refuse malformed meta', () => {
  const args = JSON.stringify({ queries: ['dsh'], url: 'https://e.com' })
  const searchMeta = {
    sources: [{ url: 'https://e.com/a', title: 'Docs', snippet: 'S', publishedAt: '2026-01-01' }],
    truncated: true,
    answer: 'Answer',
  }
  assert.deepEqual(presenter.result('web_search', args, {
    content: [{ type: 'text', text: 'raw' }], isError: false, meta: searchMeta as never,
  }), { card: 'web', kind: 'search', sources: searchMeta.sources, truncated: true, answer: 'Answer' })
  assert.deepEqual(presenter.result('web_search', args, {
    content: [{ type: 'text', text: 'raw' }], isError: false,
    meta: { sources: [{ url: 'https://e.com' }], truncated: false } as never,
  }), { card: 'web', kind: 'search', sources: [{ url: 'https://e.com' }], truncated: false })
  for (const meta of [
    { sources: [{ url: 'https://e.com' }, { title: 'missing url' }], truncated: false },
    { sources: [{ url: 'https://e.com', title: 7 }], truncated: false },
    { sources: [{ url: 'https://e.com', publishedAt: 7 }], truncated: false },
    { sources: [{ url: 'https://e.com' }], truncated: 'no' },
    { sources: [{ url: 'https://e.com' }], truncated: false, answer: 7 },
  ]) {
    assert.equal(presenter.result('web_search', args, {
      content: [{ type: 'text', text: 'raw' }], isError: false, meta: meta as never,
    }), undefined, JSON.stringify(meta))
  }
  assert.deepEqual(presenter.result('web_fetch', args, {
    content: [{ type: 'text', text: 'raw' }], isError: false,
    meta: { url: 'https://e.com/final', statusCode: 200, truncated: true } as never,
  }), { card: 'web', kind: 'fetch', url: 'https://e.com/final', statusCode: 200, truncated: true })
  for (const meta of [
    { url: 'https://e.com', statusCode: '200', truncated: false },
    { url: 'https://e.com', statusCode: 200, truncated: 'no' },
    { url: 7, statusCode: 200, truncated: false },
  ]) {
    assert.equal(presenter.result('web_fetch', args, {
      content: [{ type: 'text', text: 'raw' }], isError: false, meta: meta as never,
    }), undefined, JSON.stringify(meta))
  }
})

test('exit_plan_mode: the full plan body rides the generic card content (Host presentCall parity)', () => {
  const plan = '# Upgrade 0.5.7\n## Scope\n- goal dock\n- plan review\n## Execution\nship it'
  const view = presenter.call('exit_plan_mode', JSON.stringify({ plan }))
  assert.deepEqual(view, {
    card: 'generic',
    title: 'Upgrade 0.5.7',
    kind: 'other',
    content: [{ type: 'text', text: plan }],
  })
})

test('exit_plan_mode: an invalid plan shape keeps the generic tool card (never a guessed body)', () => {
  // No heading start.
  assert.equal(presenter.call('exit_plan_mode', JSON.stringify({ plan: 'just text' })), undefined)
  // Empty plan.
  assert.equal(presenter.call('exit_plan_mode', JSON.stringify({ plan: '' })), undefined)
  // Missing plan field.
  assert.equal(presenter.call('exit_plan_mode', JSON.stringify({ other: 1 })), undefined)
  // Malformed args JSON.
  assert.equal(presenter.call('exit_plan_mode', 'not json'), undefined)
})

test('unknown/other tools: undefined (the existing Client fallbacks stay authoritative)', () => {
  assert.equal(presenter.call('read', JSON.stringify({ path: 'a.ts' })), undefined)
  assert.equal(presenter.call('web_search', JSON.stringify({ query: 'x' })), undefined)
  assert.equal(presenter.call('totally_custom', '{}'), undefined)
  assert.equal(presenter.call('bash', 'not-json'), undefined)
})

test('the client presenter never invents a Schedule Host presentation', () => {
  // A Remote Client has no Host tool registry: the rc1 Schedule tools declare
  // only a tool-authored `presentCall`/canonical JSON result, no durable
  // presentation metadata. The shared `toolCardHeader` fallback owns the card
  // identity; the Client presenter must not fabricate a Schedule view (nor turn
  // a matching-looking durable `meta` into one).
  for (const name of ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'schedule_update', 'schedule_delete']) {
    assert.equal(presenter.call(name, JSON.stringify({ id: 's1', title: 'Morning report', action: 'delete' })), undefined, `${name} call`)
    assert.equal(
      presenter.result(name, JSON.stringify({ id: 's1' }), {
        content: [{ type: 'text', text: '{"id":"s1","kind":"rrule","status":"active"}' }],
        isError: false,
        // A legacy/foreign metadata payload shaped like a Schedule task is
        // still not a Host-authored presentation contract.
        meta: { id: 's1', kind: 'rrule', status: 'active', code: 'schedule_conflict' },
      }),
      undefined,
      `${name} result`,
    )
  }
})

// ---------------------------------------------------------------------------
// Result view: name-scoped dsh-web-aligned card recognition.
//
// dsh-web selects a Client result card by the wire name PLUS a per-card
// minimum contract, so a NON-read tool returning read-shaped metadata (or a
// NON-write tool returning empty diffs) must NOT gain that card. The
// recognized shapes are: a generic applied diff (any name, non-empty valid
// `meta.diffs`), a write fallback diff (`write` only, from the call args), and
// a read card (`read` only, with a valid read call + window + file envelope).
// ---------------------------------------------------------------------------

test('result: a foreign tool with read-shaped metadata does not get a read card', () => {
  // A NON-read tool that returns valid read window metadata and a file
  // envelope must NOT be decoded as a read card (Web `validReadCall` names the
  // tool). The presenter returns undefined so the raw result stays with the
  // generic renderer — the SAME result a no-presenter sink shows.
  const readMeta = { path: 'src/a.ts', offset: 1, lines: [{ number: 1, text: 'a' }], totalLines: 1 }
  for (const name of ['third_party_probe', 'web_search', 'totally_custom']) {
    assert.equal(presenter.result(name, JSON.stringify({ file_path: 'src/a.ts' }), {
      content: [{ type: 'text', text: READ_ENVELOPE }],
      isError: false,
      meta: readMeta,
    }), undefined, `${name} must not gain a read card`)
  }
})

test('result: a read call must carry a valid file path and window to get a read card', () => {
  // dsh-web `validReadCall` gates the read card on the CALL too: a non-empty
  // `file_path` and optional `offset`/`limit` as positive integers. A read row
  // with a missing/blank path or a bad window ARG is refused even when its
  // metadata and envelope are well-formed.
  const meta = { path: 'src/a.ts', offset: 1, lines: [{ number: 1, text: 'a' }], totalLines: 1 }
  const readWith = (args: Record<string, unknown>): ReturnType<typeof presenter.result> => presenter.result('read', JSON.stringify(args), {
    content: [{ type: 'text', text: READ_ENVELOPE }], isError: false, meta: meta as never,
  })
  assert.equal(readWith({}), undefined, 'missing file_path')
  assert.equal(readWith({ file_path: '' }), undefined, 'empty file_path')
  assert.equal(readWith({ file_path: '   ' }), undefined, 'blank file_path')
  assert.equal(readWith({ file_path: 'src/a.ts', offset: 0 }), undefined, 'offset 0')
  assert.equal(readWith({ file_path: 'src/a.ts', offset: 1.5 }), undefined, 'fractional offset')
  assert.equal(readWith({ file_path: 'src/a.ts', limit: -2 }), undefined, 'negative limit')
  assert.equal(readWith({ file_path: 'src/a.ts', offset: 1, limit: 10 })?.card, 'read', 'a valid read call is accepted')
})

test('result: a real read result renders the read card from its metadata and envelope', () => {
  // The tool's OWN metadata + envelope: the read view the tool declared (the
  // first-party positive). Like the tool's own `readMetaFromMeta`, an EMPTY
  // metadata path is still accepted (it can never claim the `path` target kind
  // afterwards), a language hint rides along, and the envelope body becomes
  // `content` (the documented degradation path).
  const read = (meta: Record<string, unknown>): ReturnType<typeof presenter.result> => presenter.result('read', JSON.stringify({ file_path: 'src/a.ts' }), {
    content: [{ type: 'text', text: READ_ENVELOPE }], isError: false, meta: meta as never,
  })
  const view = read({ path: 'src/a.ts', offset: 1, lines: [{ number: 1, text: 'a' }], totalLines: 1, lang: 'ts' })
  assert.ok(view !== undefined && view.card === 'read')
  assert.equal(view.path, 'src/a.ts')
  assert.equal(view.offset, 1)
  assert.equal(view.totalLines, 1)
  assert.equal(view.lang, 'ts')
  assert.deepEqual(view.content, [{ type: 'text', text: '1: a' }])
  // An empty metadata path is accepted exactly like the Host read tool.
  const emptyPath = read({ path: '', offset: 1, lines: [{ number: 1, text: 'a' }], totalLines: 1 })
  assert.equal(emptyPath?.card, 'read')
})

test('result: a foreign tool cannot fabricate a write diff from empty diffs', () => {
  // dsh-web's write fallback is keyed on the `write` NAME, not on a metadata
  // `operation`/`diffs` marker a foreign tool could emit. A NON-write tool that
  // returns `operation:create` + `diffs:[]` + a `content` argument must NOT
  // get a synthesized write diff.
  for (const name of ['third_party_probe', 'edit', 'apply_patch']) {
    assert.equal(presenter.result(name, JSON.stringify({ file_path: 'src/new.ts', content: 'fresh\n' }), {
      content: [{ type: 'text', text: 'written' }],
      isError: false,
      meta: { operation: 'create', path: 'src/new.ts', diffs: [], content: 'fresh\n' },
    }), undefined, `${name} must not fabricate a write diff`)
  }
})

test('result: a write diff reaches the result view only with a result path', () => {
  // dsh-web shows a write's args diff, but PiTui's `targetKind:path` needs a
  // TOOL-AUTHORED result path (owner correction: display capability is not
  // source proof). So `presenter.result` returns a write diff ONLY when the
  // RESULT declares a non-empty `meta.path` (branch B — the diff path comes
  // from the result metadata). A write with NO result path yields `undefined`
  // from `result()`; its args-derived diff rides the `call()`/renderToolBody
  // fallback, never a synthetic `args.file_path` result path.
  const writeResult = (args: Record<string, unknown>, meta: unknown): ReturnType<typeof presenter.result> =>
    presenter.result('write', JSON.stringify(args), { content: [{ type: 'text', text: 'written' }], isError: false, meta: meta as never })
  const writeArgs = { file_path: 'src/new.ts', content: 'fresh\n' }

  // W05-A: no result metadata -> no Result View; the CALL view carries the diff.
  assert.equal(writeResult(writeArgs, undefined), undefined, 'W05-A: meta absent, no synthetic result path')
  const callDiff = presenter.call('write', JSON.stringify(writeArgs))
  assert.ok(callDiff !== undefined && callDiff.card === 'diff', 'W05-A: the args diff rides the call view')
  assert.deepEqual(callDiff.diffs, [{ path: 'src/new.ts', oldText: null, newText: 'fresh\n' }])

  // W05-B/W05-C: empty or malformed diffs with NO result path -> no Result View.
  assert.equal(writeResult(writeArgs, { diffs: [] }), undefined, 'W05-B: empty diffs, no result path')
  assert.equal(writeResult(writeArgs, { diffs: [{ foo: 1 }] }), undefined, 'W05-C: malformed diffs, no result path')
  assert.equal(writeResult(writeArgs, { operation: 'delete', diffs: [] }), undefined, 'a stray operation marker, no result path')

  // W05-D: a RESULT-declared path rebuilds the diff from the args content.
  const withPath = writeResult({ file_path: 'src/new.ts', content: 'fresh\n' }, { path: 'src/new.ts', diffs: [] })
  assert.equal(withPath?.card, 'diff', 'W05-D: a result path backs the diff')
  assert.deepEqual(withPath?.card === 'diff' ? withPath.diffs : undefined, [{ path: 'src/new.ts', oldText: null, newText: 'fresh\n' }])

  // W05-E: the RESULT path wins over a different `args.file_path` (pathFromMeta).
  const canonical = writeResult({ file_path: 'src/b.ts', content: 'x' }, { path: '/repo/canonical.ts', diffs: [] })
  assert.deepEqual(canonical?.card === 'diff' ? canonical.diffs : undefined, [{ path: '/repo/canonical.ts', oldText: null, newText: 'x' }], 'W05-E: the result path wins')
  // W05-E TSP sink: feed the REAL presenter Result View through the read-only
  // `toolTargetKind` authority. The result diff path '/repo/canonical.ts' does
  // NOT match the displayed target 'src/b.ts', so the target kind stays
  // 'text' (the Show-vs-proof boundary: a result path only proves `path` on an
  // exact/relativized match with the displayed target).
  assert.equal(toolTargetKind('src/b.ts', { callView: undefined, resultView: canonical }, '/repo'), 'text', 'W05-E: a non-matching result path stays text')

  // The write diff is built from the args content, so both `file_path` and
  // `content` must be present (the call view and branch B both need them).
  assert.equal(presenter.call('write', JSON.stringify({ file_path: 'src/a.ts' })), undefined, 'no content argument (call)')
  assert.equal(writeResult({ file_path: 'src/a.ts' }, { path: 'src/a.ts', diffs: [] }), undefined, 'no content argument (branch B)')
  assert.equal(writeResult({ content: 'x' }, { path: 'src/a.ts', diffs: [] }), undefined, 'no file_path argument (branch B)')
})

test('call: a write of empty content or a delete edit still forms its diff', () => {
  // A legal EMPTY new text is a real value, not an absent one: an empty-file
  // write (`content: ''`) and a delete edit (`new_string: ''`) must keep their
  // args diff (owner W05-F/W05-G). The diff is display-only (the call view is
  // never a `targetKind:path` proof).
  const emptyWrite = presenter.call('write', JSON.stringify({ file_path: 'src/empty.ts', content: '' }))
  assert.ok(emptyWrite !== undefined && emptyWrite.card === 'diff', 'W05-F: an empty write still forms its call diff')
  assert.deepEqual(emptyWrite.diffs, [{ path: 'src/empty.ts', oldText: null, newText: '' }])
  const deleteEdit = presenter.call('edit', JSON.stringify({ file_path: 'src/a.ts', old_string: 'a', new_string: '' }))
  assert.ok(deleteEdit !== undefined && deleteEdit.card === 'diff', 'W05-G: a delete edit keeps its call diff')
  assert.deepEqual(deleteEdit.diffs, [{ path: 'src/a.ts', oldText: 'a', newText: '' }])
})

test('result: an edit result never fabricates a before-image from empty diffs', () => {
  // `edit` gets no write-style fallback: an empty/missing/bad diff list stays
  // `undefined` (the Host edit presenter declines too). A valid NON-EMPTY
  // `diffs` list still renders those hunks (the generic applied diff below).
  const edit = (meta: unknown): ReturnType<typeof presenter.result> => presenter.result('edit', JSON.stringify({ file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }), {
    content: [{ type: 'text', text: 'edited' }], isError: false, meta: meta as never,
  })
  assert.equal(edit({ operation: 'create', path: 'src/a.ts', diffs: [] }), undefined, 'empty diffs')
  assert.equal(edit({ path: 'src/a.ts' }), undefined, 'no diffs field')
  assert.equal(edit({ path: 'src/a.ts', diffs: [{ foo: 1 }] }), undefined, 'malformed diffs')
  assert.equal(edit(undefined), undefined, 'no metadata')
  const applied = edit({ path: 'src/a.ts', diffs: [{ path: 'src/a.ts', oldText: 'a', newText: 'b' }] })
  assert.equal(applied?.card, 'diff', 'a valid applied diff still renders')
})

test('result: a generic applied diff survives empty or non-text result content', () => {
  // dsh-web's `GenericToolCard` calls `diffCardModel` for ANY tool name: a
  // valid NON-EMPTY `meta.diffs` renders those recorded hunks regardless of the
  // result content (empty or non-text). Tightening the read/write recognition
  // must NOT disable this generic applied-diff compatibility. The paths come
  // from the diffs themselves (an empty top-level `path` does not decide it).
  const diffs = [{ path: 'src/a.ts', oldText: 'a', newText: 'b' }]
  for (const content of [[], [{ type: 'image' } as never], [{ type: 'text', text: '' }], [{ type: 'text', text: 'ok' }]]) {
    const view = presenter.result('third_party_probe', JSON.stringify({}), { content: content as never, isError: false, meta: { path: '', diffs } })
    assert.equal(view?.card, 'diff', `content ${JSON.stringify(content)}: applied diff still renders`)
    assert.deepEqual(view?.card === 'diff' ? view.diffs : undefined, diffs)
  }
  // isError refuses the view even with valid diffs (never a fake success).
  assert.equal(presenter.result('third_party_probe', JSON.stringify({}), {
    content: [{ type: 'text', text: 'ok' }], isError: true, meta: { diffs },
  }), undefined, 'a failed call yields no view')
})

test('result: malformed metadata degrades without a view and keeps the raw result', () => {
  // Bad shapes are refused like the tool's own `diffsFromMeta`/`readMetaFromMeta`
  // refuse them — never a throw, never a fabricated view. The raw result/error
  // is preserved by the generic renderer the undefined return hands back to.
  const result = (name: string, args: string, meta: unknown, content: readonly unknown[] = [{ type: 'text', text: 'raw' }]): ReturnType<typeof presenter.result> =>
    presenter.result(name, args, { content: content as never, isError: false, meta: meta as never })
  // A malformed diff entry is refused (missing newText / bad oldText / not an object).
  assert.equal(result('third_party_probe', '{}', { path: 'a', diffs: [{ path: 'a' }] }), undefined, 'diff entry without newText')
  assert.equal(result('third_party_probe', '{}', { path: 'a', diffs: [{ path: 'a', oldText: null }] }), undefined, 'diff entry without newText (null oldText)')
  assert.equal(result('third_party_probe', '{}', { path: 'a', diffs: [{ path: 'a', oldText: 7, newText: 'b' }] }), undefined, 'diff entry with a bad oldText')
  assert.equal(result('third_party_probe', '{}', { path: 'a', diffs: [1] }), undefined, 'diff entry that is not an object')
  // A read whose content is not exactly one file envelope is refused.
  const read = (content: readonly unknown[]): ReturnType<typeof presenter.result> => result('read', JSON.stringify({ file_path: 'src/a.ts' }), { path: 'src/a.ts', offset: 1, lines: [{ number: 1, text: 'a' }], totalLines: 1 }, content)
  assert.equal(read([{ type: 'text', text: 'ok' }]), undefined, 'not an envelope')
  assert.equal(read([{ type: 'text', text: '<path>src/a.ts</path>\n<type>directory</type>\n<content>\n1: a\n</content>' }]), undefined, 'not a file type')
  assert.equal(read([{ type: 'image' } as never]), undefined, 'non-text content')
  assert.equal(read([{ type: 'text', text: READ_ENVELOPE }, { type: 'text', text: 'extra' }]), undefined, 'multiple content blocks')
  // A `write` with valid args but NO result path yields no Result View even
  // when the metadata is malformed (owner W05-C) — the args diff rides the
  // call view, so a bad metadata shape never fabricates a synthetic result path.
  const writeNoPath = presenter.result('write', JSON.stringify({ file_path: 'src/a.ts', content: 'x' }), {
    content: [{ type: 'text', text: 'raw' }], isError: false, meta: { diffs: [{ foo: 1 }] },
  })
  assert.equal(writeNoPath, undefined, 'malformed diffs with no result path: no Result View')
})

test('result: the read metadata must survive the same window validation the tool applies', () => {
  // The meta is deliberately malformed here, so it crosses the JSON boundary
  // as `never`: feeding the bad shapes is exactly what this case proves.
  const read = (meta: Record<string, unknown>): ReturnType<typeof presenter.result> => presenter.result('read', JSON.stringify({ file_path: 'src/a.ts' }), {
    content: [{ type: 'text', text: READ_ENVELOPE }], isError: false, meta: meta as never,
  })
  const base = { path: 'src/a.ts', offset: 1, totalLines: 1, lines: [{ number: 1, text: 'a' }] }
  assert.ok(read(base) !== undefined, 'the well-formed window is accepted')
  // Every shape the tool's own `readMetaFromMeta` rejects must be rejected
  // here too: a fractional window, a zero or out-of-range line, out-of-order
  // lines, a fractional offset, a negative total and a non-string language.
  assert.equal(read({ ...base, lines: [{ number: 1.5, text: 'a' }] }), undefined, 'fractional line number')
  assert.equal(read({ ...base, lines: [{ number: 0, text: 'a' }] }), undefined, 'line number 0')
  assert.equal(read({ ...base, lines: [{ number: 2, text: 'a' }] }), undefined, 'line beyond totalLines')
  assert.equal(read({ ...base, offset: 1, totalLines: 3, lines: [{ number: 2, text: 'a' }, { number: 1, text: 'b' }] }), undefined, 'lines out of order')
  assert.equal(read({ ...base, offset: 0 }), undefined, 'offset 0')
  assert.equal(read({ ...base, offset: 1.5 }), undefined, 'fractional offset')
  assert.equal(read({ ...base, totalLines: -1 }), undefined, 'negative totalLines')
  assert.equal(read({ ...base, lang: 7 }), undefined, 'non-string lang')
  assert.equal(read({ ...base, path: 42 }), undefined, 'non-string path')
})

test('result: a row whose args are not a JSON object yields no view', () => {
  // The Direct bridge parses the args JSON BEFORE consulting the tool, so a
  // row whose args are not a JSON object never reaches a Host `presentResult`
  // at all. A MERGED read group is exactly that row: its args are the literal
  // `'2 files'` and it INHERITS the first read's metadata and result blocks.
  // If the Client derivation ignored this gate, the merged group would render
  // as ONE file instead of the two-file tree the card actually shows.
  assert.equal(presenter.result('read', '2 files', {
    content: [{ type: 'text', text: READ_ENVELOPE }],
    isError: false,
    meta: { path: 'src/a.ts', offset: 1, lines: [{ number: 1, text: 'a' }], totalLines: 1 },
  }), undefined)
})

test('result: a failed call yields no view', () => {
  // The tool's own Host `presentResult` returns nothing for a failed call; the
  // Client derivation must agree, or the two branches render a failure
  // differently.
  assert.equal(presenter.result('read', JSON.stringify({ file_path: 'src/a.ts' }), {
    content: [{ type: 'text', text: READ_ENVELOPE }],
    isError: true,
    meta: { path: 'src/a.ts', offset: 1, lines: [{ number: 1, text: 'a' }], totalLines: 1 },
  }), undefined)
})

test('terminal tools keep fixed titles and documented identity summaries on replay', () => {
  assert.deepEqual(
    toolCardHeader('terminal_open', JSON.stringify({ type: 'shell', name: 'main', cwd: '/ws/terminal' }), '/ws'),
    { title: 'Open terminal', summary: 'main · terminal' },
  )
  assert.deepEqual(
    toolCardHeader('terminal_open', JSON.stringify({ type: 'shell', cwd: '/outside' }), '/ws'),
    { title: 'Open terminal', summary: 'shell · /outside' },
  )
  assert.deepEqual(
    toolCardHeader('terminal_close', JSON.stringify({ sessionId: 'pty-3' })),
    { title: 'Close terminal', summary: 'pty-3' },
  )
  assert.deepEqual(toolCardHeader('terminal_list', '{}'), { title: 'List terminals', summary: '' })
  assert.deepEqual(toolCardHeader('user_terminal_list', '{}'), { title: 'List user terminals', summary: '' })
  assert.deepEqual(
    toolCardHeader('user_terminal_read', JSON.stringify({ id: 'term-1' })),
    { title: 'Read user terminal', summary: 'term-1' },
  )
  assert.deepEqual(
    toolCardHeader('user_terminal_read', JSON.stringify({ id: 'term-1', lines: 20 })),
    { title: 'Read user terminal', summary: 'term-1 · 20 lines' },
  )
  for (const lines of [0, -1, 1.5, '20']) {
    assert.deepEqual(
      toolCardHeader('user_terminal_read', JSON.stringify({ id: 'term-1', lines })),
      { title: 'Read user terminal', summary: 'term-1' },
    )
  }

  // Absent, mistyped or unparseable arguments never leak raw JSON or
  // unrelated request fields; the fixed title remains with an empty summary.
  assert.deepEqual(toolCardHeader('terminal_open', '{"prompt":"SECRET"}'), {
    title: 'Open terminal', summary: '',
  })
  assert.deepEqual(toolCardHeader('terminal_open', 'not json'), { title: 'Open terminal', summary: '' })
  assert.deepEqual(toolCardHeader('terminal_open', '[]'), { title: 'Open terminal', summary: '' })
  assert.deepEqual(toolCardHeader('terminal_close', '{}'), { title: 'Close terminal', summary: '' })
  assert.deepEqual(toolCardHeader('terminal_close', '{"sessionId":7,"secret":"x"}'), {
    title: 'Close terminal', summary: '',
  })
  assert.deepEqual(toolCardHeader('terminal_list', '{"secret":"x"}'), { title: 'List terminals', summary: '' })
  assert.deepEqual(toolCardHeader('user_terminal_list', 'not json'), { title: 'List user terminals', summary: '' })
  assert.deepEqual(toolCardHeader('user_terminal_read', '{"id":"  ","lines":5}'), {
    title: 'Read user terminal', summary: '',
  })
  assert.deepEqual(toolCardHeader('user_terminal_read', '{"secret":"x"}'), {
    title: 'Read user terminal', summary: '',
  })
})

test('terminal raw inputs render compact lines instead of raw JSON', () => {
  assert.deepEqual(
    genericRawInputLines('terminal_open', { type: 'shell', name: 'main', cwd: '/ws' }),
    ['type shell · name main · cwd /ws'],
  )
  assert.deepEqual(genericRawInputLines('terminal_open', { name: 'main' }), ['name main'])
  assert.deepEqual(genericRawInputLines('terminal_open', { type: 7, name: '', cwd: null }), [])
  assert.deepEqual(genericRawInputLines('terminal_open', {}), [])
  assert.deepEqual(genericRawInputLines('terminal_close', { sessionId: 'pty-3' }), ['session pty-3'])
  assert.deepEqual(genericRawInputLines('terminal_close', {}), [])
  assert.deepEqual(genericRawInputLines('terminal_list', {}), [])
  assert.deepEqual(genericRawInputLines('terminal_list', { secret: 'x' }), [])
  assert.deepEqual(genericRawInputLines('user_terminal_list', {}), [])
  assert.deepEqual(genericRawInputLines('user_terminal_list', { verbose: true }), [])
  assert.deepEqual(
    genericRawInputLines('user_terminal_read', { id: 'term-1', lines: 12 }),
    ['terminal term-1 (12 lines)'],
  )
  assert.deepEqual(genericRawInputLines('user_terminal_read', { id: 'term-1', lines: 0 }), ['terminal term-1'])
  assert.deepEqual(genericRawInputLines('user_terminal_read', { id: 7, lines: 12 }), [])
  assert.deepEqual(genericRawInputLines('user_terminal_read', {}), [])
})
