/**
 * Pure presentation contracts for modal Markdown copy and the collapsed Peek
 * bar.
 * @module @xmoon76/dsh-pi-tui/interaction-markdown.vitest
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import {
  fencedCodeBlock,
  formatApprovalMarkdown,
  formatQuestionMarkdown,
  renderModalPeekBar,
} from '../../src/tui/presentation/interaction-markdown.ts'
import { setTheme } from '../../src/tui/theme/runtime.ts'

afterEach(() => {
  setTheme('dark')
})

function plain(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/gu, '')
}

test('fencedCodeBlock grows the fence past embedded backtick runs and drops one trailing newline', () => {
  assert.equal(fencedCodeBlock('echo hi\n', 'sh'), '```sh\necho hi\n```')
  assert.equal(
    fencedCodeBlock('before\n```js\nconst x = 1\n```\nafter'),
    '````\nbefore\n```js\nconst x = 1\n```\nafter\n````',
  )
  assert.equal(fencedCodeBlock('line\n\n'), '```\nline\n\n```')
})

test('formatQuestionMarkdown renders one or many questions with drafts, status and masked redaction', () => {
  assert.equal(formatQuestionMarkdown([], { tab: 0, answers: [] }), '')

  const single = formatQuestionMarkdown(
    [{
      id: 'q1',
      header: 'Color',
      question: 'Pick a color?',
      detail: 'Choose carefully.',
      options: [
        { label: 'Red', description: 'warm' },
        { label: 'Blue' },
      ],
    }],
    { tab: 1, answers: [{ selected: ['Red'], custom: 'line one\nline two', skipped: false }] },
  )
  assert.equal(single, [
    '## Question: Color',
    'Pick a color?',
    'Choose carefully.',
    '- [x] **Red** — warm\n- [ ] **Blue**',
    '> Current input:\n> line one\n> line two',
  ].join('\n\n'))

  const multi = formatQuestionMarkdown(
    [
      {
        id: 'q1',
        header: 'First',
        question: 'Secret?',
        masked: true,
        options: [{ label: 'Keep' }],
      },
      {
        id: 'q2',
        question: 'Anything else?',
      },
    ],
    {
      tab: 2,
      answers: [
        { selected: ['Keep'], custom: 'TOP-SECRET-TOKEN', skipped: false },
        { selected: [], custom: '', skipped: true },
      ],
    },
  )
  assert.equal(multi, [
    '## Questions (2)',
    '### Q1: First',
    'Secret?',
    '- [x] **Keep**',
    '> Current input: [redacted]',
    '### Q2',
    'Anything else?',
    '> Status: Skipped',
  ].join('\n\n'))
  assert.equal(multi.includes('TOP-SECRET-TOKEN'), false)
})

test('formatApprovalMarkdown renders danger, reasons and semantic argument sections', () => {
  const rawCommand = '{"command":"echo ```nested```"}'
  const bash = formatApprovalMarkdown({
    toolName: 'bash',
    reason: 'Run a quick check',
    arguments: rawCommand,
  })
  assert.ok(bash.startsWith('## Approval: `bash`'))
  assert.ok(bash.includes('**Reason:** Run a quick check'))
  assert.ok(bash.includes('### Action\n\nRun command'))
  assert.ok(bash.includes('### Command\n\n````sh\necho ```nested```\n````'))

  const danger = formatApprovalMarkdown({
    toolName: 'pwsh',
    danger: true,
    reason: 'line one\nline two',
    arguments: '{"command":"Get-ChildItem"}',
  })
  assert.ok(danger.startsWith('## ⚠ Approval: `pwsh`'))
  assert.ok(danger.includes('> **Warning:** Dangerous command — review carefully'))
  assert.ok(danger.includes('### Reason\n\nline one\nline two'))
  assert.ok(danger.includes('````pwsh\nGet-ChildItem\n````') || danger.includes('```pwsh\nGet-ChildItem\n```'))

  const edit = formatApprovalMarkdown({
    toolName: 'edit',
    arguments: JSON.stringify({
      file_path: 'src/config.ts',
      old_string: 'before',
      new_string: 'after',
      replace_all: true,
      extra: { nested: true },
    }),
  })
  assert.ok(edit.includes('### Target\n\n`src/config.ts`'))
  assert.ok(edit.includes('### Before\n\n> Intended input · not verified against disk\n\n```\nbefore\n```'))
  assert.ok(edit.includes('### After\n\n```\nafter\n```'))
  assert.ok(edit.includes('### Replace all\n\nYes'))
  assert.ok(edit.includes('### Other arguments\n\n```json\n{\n  "extra": {\n    "nested": true\n  }\n}\n```'))

  const fallback = formatApprovalMarkdown({
    toolName: 'custom',
    arguments: 'not-json-{broken',
  })
  assert.ok(fallback.includes('### Arguments\n\n```\nnot-json-{broken\n```'))

  const write = formatApprovalMarkdown({
    toolName: 'write',
    arguments: JSON.stringify({ file_path: 'src/a`b.ts', content: 'hello' }),
  })
  assert.ok(write.includes('### Target\n\n```\nsrc/a`b.ts\n```'))
  assert.ok(write.includes('### New content\n\n```\nhello\n```'))
})

test('renderModalPeekBar keeps one line inside 80 and 44 columns and preserves Esc return', () => {
  setTheme('dark')
  const wide = renderModalPeekBar({
    kind: 'question',
    summary: '(1/3) A very long question summary that must be truncated before the scroll hint and return verb',
    width: 80,
    peekKeyLabel: 'Alt+P',
  })
  assert.ok(visibleWidth(wide) <= 80)
  assert.ok(plain(wide).includes('Question: (1/3)'))
  assert.ok(plain(wide).includes('↑↓/PgUp/PgDn scroll'))
  assert.ok(plain(wide).endsWith('Alt+P/Enter/Esc return'))

  const narrow = renderModalPeekBar({
    kind: 'question',
    summary: '(1/3) A very long question summary that must be truncated and fit at narrow width',
    width: 44,
    peekKeyLabel: 'Alt+P',
  })
  assert.ok(visibleWidth(narrow) <= 44)
  assert.equal(plain(narrow).includes('PgUp/PgDn scroll'), false)
  assert.ok(plain(narrow).endsWith('Alt+P/Esc return'))
  assert.ok(plain(narrow).includes('…'), 'the narrow summary is truncated with an ellipsis')

  const danger = renderModalPeekBar({
    kind: 'approval',
    summary: 'rm -rf build',
    danger: true,
    width: 44,
    peekKeyLabel: 'Alt+P',
  })
  assert.ok(visibleWidth(danger) <= 44)
  assert.ok(plain(danger).startsWith('⚠ Approval: rm -rf build'))
  assert.ok(danger.includes('\u001b['), 'the danger glyph is painted with a theme role')

  for (const width of [1, 10, 20, 44, 56, 80]) {
    const line = renderModalPeekBar({
      kind: 'approval',
      summary: 'x'.repeat(200),
      width,
      peekKeyLabel: 'Alt+P',
    })
    assert.ok(visibleWidth(line) <= width, `width ${width} must hold: ${plain(line)}`)
  }
})
