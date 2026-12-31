/**
 * Pure presentation serializers for the active Question and Approval modals:
 * clipboard Markdown plus the single-line collapsed Peek bar.
 * @module @xmoon76/dsh-pi-tui/tui/presentation/interaction-markdown
 */

import { truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import type { QuestionFlowDraft, QuestionFlowQuestion } from '../interaction/question.ts'
import type { ApprovalPromptRequest } from '../panels/approval-dialog.ts'
import { color } from '../theme/runtime.ts'
import { approvalArgumentSections } from './approval-arguments.ts'
import { sanitizedPhysicalLine } from './lines.ts'

/** Fence a code block with more backticks than the content's longest run. */
export function fencedCodeBlock(content: string, info = ''): string {
  const runs = content.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  const body = content.endsWith('\n') ? content.slice(0, -1) : content
  return body === ''
    ? `${fence}${info}\n${fence}`
    : `${fence}${info}\n${body}\n${fence}`
}

function isProbablyJson(text: string): boolean {
  const trimmed = text.trimStart()
  return trimmed.startsWith('{') || trimmed.startsWith('[')
}

function formatQuestionBody(
  question: QuestionFlowQuestion,
  answer: QuestionFlowDraft['answers'][number] | undefined,
): string[] {
  const blocks: string[] = [question.question]
  if (question.detail !== undefined && question.detail !== '') blocks.push(question.detail)
  const options = question.options ?? []
  if (options.length > 0) {
    blocks.push(options.map(option => {
      const selected = answer?.selected.includes(option.label) === true
      const description = option.description !== undefined && option.description !== ''
        ? ` — ${option.description}`
        : ''
      return `- [${selected ? 'x' : ' '}] **${option.label}**${description}`
    }).join('\n'))
  }
  if (answer !== undefined && answer.custom !== '') {
    if (question.masked === true) {
      blocks.push('> Current input: [redacted]')
    } else if (answer.custom.includes('\n')) {
      blocks.push([
        '> Current input:',
        ...answer.custom.split('\n').map(line => `> ${line}`),
      ].join('\n'))
    } else {
      blocks.push(`> Current input: ${answer.custom}`)
    }
  }
  if (answer !== undefined && answer.skipped
    && answer.selected.length === 0 && answer.custom === '') {
    blocks.push('> Status: Skipped')
  }
  return blocks
}

/** Serialize the active Question batch and its current drafts as Markdown. */
export function formatQuestionMarkdown(
  questions: readonly QuestionFlowQuestion[],
  draft: QuestionFlowDraft,
): string {
  if (questions.length === 0) return ''
  if (questions.length === 1) {
    const question = questions[0]!
    const heading = question.header !== undefined && question.header !== ''
      ? `## Question: ${question.header}`
      : '## Question'
    return [heading, ...formatQuestionBody(question, draft.answers[0])].join('\n\n')
  }
  const blocks: string[] = [`## Questions (${questions.length})`]
  questions.forEach((question, index) => {
    const suffix = question.header !== undefined && question.header !== ''
      ? `: ${question.header}`
      : ''
    blocks.push([
      `### Q${index + 1}${suffix}`,
      ...formatQuestionBody(question, draft.answers[index]),
    ].join('\n\n'))
  })
  return blocks.join('\n\n')
}

/** Serialize one Approval prompt as Markdown without touching its raw bytes. */
export function formatApprovalMarkdown(request: ApprovalPromptRequest): string {
  const blocks: string[] = [
    request.danger === true
      ? `## ⚠ Approval: \`${request.toolName}\``
      : `## Approval: \`${request.toolName}\``,
  ]
  if (request.danger === true) {
    blocks.push('> **Warning:** Dangerous command — review carefully')
  }
  const reason = request.reason
  if (reason !== undefined && reason !== '') {
    blocks.push(reason.includes('\n') ? `### Reason\n\n${reason}` : `**Reason:** ${reason}`)
  }
  if (request.arguments !== undefined && request.arguments !== '') {
    for (const section of approvalArgumentSections(request.toolName, request.arguments)) {
      const parts: string[] = []
      if (section.heading === 'Before') {
        parts.push('> Intended input · not verified against disk')
      }
      switch (section.heading) {
        case 'Command':
          parts.push(fencedCodeBlock(section.text, request.toolName === 'pwsh' ? 'pwsh' : 'sh'))
          break
        case 'Before':
        case 'After':
        case 'New content':
        case 'Inserted text':
          parts.push(fencedCodeBlock(section.text))
          break
        case 'Arguments':
        case 'Other arguments':
          parts.push(fencedCodeBlock(section.text, isProbablyJson(section.text) ? 'json' : ''))
          break
        case 'Target':
          parts.push(section.text.includes('\n') || section.text.includes('`')
            ? fencedCodeBlock(section.text)
            : `\`${section.text}\``)
          break
        default:
          parts.push(section.text)
          break
      }
      blocks.push([`### ${section.heading}`, ...parts].join('\n\n'))
    }
  }
  return blocks.join('\n\n')
}

/** Render the one-line collapsed modal bar, preserving `Esc return` and a
 *  single physical line at every width. */
export function renderModalPeekBar(options: {
  readonly kind: 'question' | 'approval'
  readonly summary: string
  readonly danger?: boolean
  readonly width: number
  readonly peekKeyLabel: string
}): string {
  const width = Math.max(1, Math.floor(options.width))
  const prefix = options.danger === true
    ? `${color.error('⚠')} `
    : `${color.primary('‣')} `
  const label = options.kind === 'question' ? 'Question' : 'Approval'
  const summary = sanitizedPhysicalLine(options.summary)
  const fullReturn = `${options.peekKeyLabel}/Enter/Esc return`
  const compactReturn = `${options.peekKeyLabel}/Esc return`
  let returnVerb = width >= 56 ? fullReturn : compactReturn
  if (visibleWidth(prefix) + visibleWidth(returnVerb) > width) returnVerb = 'Esc return'
  const separator = ' · '
  const scrollHint = '↑↓/PgUp/PgDn scroll'
  const summaryLead = summary === '' ? '' : ': '
  const prefixWidth = visibleWidth(prefix)
  const labelWidth = visibleWidth(label)
  const returnWidth = visibleWidth(returnVerb)
  let includeScroll = false
  let summaryBudget = 0
  if (summary === '') {
    includeScroll = prefixWidth + labelWidth + visibleWidth(separator)
      + visibleWidth(scrollHint) + visibleWidth(separator) + returnWidth <= width
  } else {
    const leadWidth = visibleWidth(summaryLead)
    const withScrollMinimum = prefixWidth + labelWidth + leadWidth + 12
      + visibleWidth(separator) + visibleWidth(scrollHint) + visibleWidth(separator) + returnWidth
    if (withScrollMinimum <= width) {
      includeScroll = true
      summaryBudget = width - (prefixWidth + labelWidth + leadWidth
        + visibleWidth(separator) + visibleWidth(scrollHint) + visibleWidth(separator) + returnWidth)
    } else {
      summaryBudget = width - (prefixWidth + labelWidth + leadWidth
        + visibleWidth(separator) + returnWidth)
    }
  }
  let line = `${prefix}${label}`
  if (summary !== '' && summaryBudget > 0) {
    line += `${summaryLead}${truncateToWidth(summary, summaryBudget, '…')}`
  }
  if (includeScroll) line += `${separator}${scrollHint}`
  line += `${separator}${returnVerb}`
  if (visibleWidth(line) > width) {
    line = `${prefix}${returnVerb}`
    if (visibleWidth(line) > width) line = truncateToWidth(line, width, '…')
  }
  return line
}
