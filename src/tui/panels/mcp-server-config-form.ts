/**
 * FR4 / SUX-07 — the PURE renderer/field model of the MCP server configuration
 * form.
 *
 * It owns no authority: every fact comes from the controller's
 * {@link McpEditorSnapshot}, every intent goes back to the controller. It never
 * reads the Host, never writes, never opens an overlay and keeps no second
 * queue — splitting it out only keeps the page's paint path readable.
 *
 * The fixed grouping is Identity (name/transport/enabled) → Connection
 * (command/cwd or url) → Parameters (args rows / env or header key-value rows)
 * → Status (the captured revision and the current write state).
 *
 * SUX-07: each field is a selectable row whose value wraps on real cells. The
 * row itself never activates a draft mutation; the page paints the explicit
 * verb (`Edit [Enter]`, `Switch [Enter]`, …) as its own target.
 *
 * @module @xmoon76/dsh-pi-tui/tui/panels/mcp-server-config-form
 */

import { truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import type { McpEditorSnapshot } from '../../app/command/mcp-servers.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { color } from '../theme/runtime.ts'

/** The fixed form groups, in paint order. */
export type McpFormGroup = 'Identity' | 'Connection' | 'Parameters' | 'Status'

/** What activating one row does. */
export type McpFormAction =
  | { readonly kind: 'edit-name' }
  | { readonly kind: 'cycle-transport' }
  | { readonly kind: 'toggle-enabled' }
  | { readonly kind: 'edit-text'; readonly field: 'command' | 'cwd' | 'url' }
  | { readonly kind: 'edit-arg'; readonly index: number }
  | { readonly kind: 'edit-dict-key'; readonly field: 'env' | 'headers'; readonly key: string }
  | { readonly kind: 'edit-dict-value'; readonly field: 'env' | 'headers'; readonly key: string }
  /** Flip the stored FORM of one value (reference ⇄ literal). */
  | { readonly kind: 'cycle-dict-form'; readonly field: 'env' | 'headers'; readonly key: string }
  | { readonly kind: 'add-arg' }
  | { readonly kind: 'add-dict-row'; readonly field: 'env' | 'headers' }

/** One focusable form row. */
export interface McpFormRow {
  /** Stable identity within one draft (used for focus retention). */
  readonly id: string
  readonly group: McpFormGroup
  readonly label: string
  readonly value: string
  readonly action: McpFormAction
  /** Rows a `backspace` may remove (arg / dict key rows). */
  readonly removable?: boolean
  /** Dict KEY rows the base layer owns: the official per-key unset RESTORES
   *  the inherited value, so Remove is not offered for them. */
  readonly inheritedKey?: boolean
}

/** Whether one string is a stored `${credential:REF}` reference. */
function isCredentialReference(value: string): boolean {
  return /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/u.test(value)
}

/** The display value of one stored dict value: a reference is shown verbatim
 *  (it is not a secret), a plain literal is only reported as `Set (hidden)` —
 *  the form never re-displays a stored secret-ish value it did not just type. */
function dictValueText(value: string): string {
  if (value === '') return '(empty)'
  return isCredentialReference(value) ? value : 'Set (hidden)'
}

/**
 * Build the form's field list from one editor snapshot (deterministic).
 * `formOf` supplies the EXPLICIT storage form the user chose for one value (the
 * controller owns it).
 */
export function mcpFormRows(
  editor: McpEditorSnapshot,
  formOf: (field: 'env' | 'headers', key: string) => 'reference' | 'literal' = (_field, _key) => 'reference',
  keyRemovable: (field: 'env' | 'headers', key: string) => boolean = (_field, _key) => true,
): readonly McpFormRow[] {
  const rows: McpFormRow[] = []
  if (editor.nameEditable) {
    rows.push({ id: 'name', group: 'Identity', label: 'Name', value: editor.name === '' ? '(required)' : editor.name, action: { kind: 'edit-name' } })
  } else {
    rows.push({ id: 'name', group: 'Identity', label: 'Name', value: `${editor.name} (fixed)`, action: { kind: 'edit-name' } })
  }
  rows.push({
    id: 'transport',
    group: 'Identity',
    label: 'Transport',
    value: editor.transport,
    action: { kind: 'cycle-transport' },
  })
  rows.push({
    id: 'enabled',
    group: 'Identity',
    label: 'Enabled',
    value: editor.enabled ? 'yes' : 'no',
    action: { kind: 'toggle-enabled' },
  })
  if (editor.transport === 'stdio') {
    rows.push({
      id: 'command',
      group: 'Connection',
      label: 'Command',
      value: editor.command === '' ? '(required)' : editor.command,
      action: { kind: 'edit-text', field: 'command' },
    })
    rows.push({
      id: 'cwd',
      group: 'Connection',
      label: 'Working dir',
      value: editor.cwd === '' ? '(none)' : editor.cwd,
      action: { kind: 'edit-text', field: 'cwd' },
    })
    rows.push({ id: 'arg-add', group: 'Parameters', label: 'Arguments', value: `+ Add argument (${String(editor.args.length)})`, action: { kind: 'add-arg' } })
    for (const [index, arg] of editor.args.entries()) {
      rows.push({
        id: `arg:${String(index)}`,
        group: 'Parameters',
        label: `Arg ${String(index + 1)}`,
        value: arg === '' ? '(empty)' : arg,
        action: { kind: 'edit-arg', index },
        removable: true,
      })
    }
    rows.push({ id: 'env-add', group: 'Parameters', label: 'Env', value: '+ Add env var', action: { kind: 'add-dict-row', field: 'env' } })
    for (const entry of editor.env) {
      const envRemovable = keyRemovable('env', entry.key)
      rows.push({
        id: `env-key:${entry.key}`,
        group: 'Parameters',
        label: 'Env key',
        // A base-owned key states WHY Remove is not offered instead of
        // silently omitting the fact.
        value: envRemovable ? entry.key : `${entry.key} · Inherited · cannot remove here`,
        action: { kind: 'edit-dict-key', field: 'env', key: entry.key },
        ...envRemovable ? { removable: true } : { inheritedKey: true },
      })
      rows.push({
        id: `env-value:${entry.key}`,
        group: 'Parameters',
        label: `Env ${entry.key}`,
        value: dictValueText(entry.value),
        action: { kind: 'edit-dict-value', field: 'env', key: entry.key },
      })
      rows.push({
        id: `env-form:${entry.key}`,
        group: 'Parameters',
        label: `Env ${entry.key} stored as`,
        value: formOf('env', entry.key) === 'reference' ? 'Credential reference' : 'Literal (stored in profile)',
        action: { kind: 'cycle-dict-form', field: 'env', key: entry.key },
      })
    }
  } else {
    rows.push({
      id: 'url',
      group: 'Connection',
      label: 'URL',
      value: editor.url === '' ? '(required)' : editor.url,
      action: { kind: 'edit-text', field: 'url' },
    })
    rows.push({ id: 'header-add', group: 'Parameters', label: 'Headers', value: '+ Add header', action: { kind: 'add-dict-row', field: 'headers' } })
    for (const entry of editor.headers) {
      const headerRemovable = keyRemovable('headers', entry.key)
      rows.push({
        id: `header-key:${entry.key}`,
        group: 'Parameters',
        label: 'Header key',
        value: headerRemovable ? entry.key : `${entry.key} · Inherited · cannot remove here`,
        action: { kind: 'edit-dict-key', field: 'headers', key: entry.key },
        ...headerRemovable ? { removable: true } : { inheritedKey: true },
      })
      rows.push({
        id: `header-value:${entry.key}`,
        group: 'Parameters',
        label: `Header ${entry.key}`,
        value: dictValueText(entry.value),
        action: { kind: 'edit-dict-value', field: 'headers', key: entry.key },
      })
      rows.push({
        id: `header-form:${entry.key}`,
        group: 'Parameters',
        label: `Header ${entry.key} stored as`,
        value: formOf('headers', entry.key) === 'reference' ? 'Credential reference' : 'Literal (stored in profile)',
        action: { kind: 'cycle-dict-form', field: 'headers', key: entry.key },
      })
    }
  }
  return rows
}

/** Pad/truncate one painted line to exactly `width` cells. */
function fit(text: string, width: number): string {
  if (width <= 0) return ''
  const clamped = truncateToWidth(text, width, '…', false)
  const padding = width - visibleWidth(clamped)
  return padding > 0 ? clamped + ' '.repeat(padding) : clamped
}

/** Wrap one field value with a hanging indent, hard-splitting long tokens. */
function wrapFieldLines(marker: string, label: string, value: string, width: number, valueInk: (text: string) => string): string[] {
  const safeLabel = sanitizedPhysicalLine(label)
  const prefix = `${safeLabel}: `
  const prefixWidth = visibleWidth(prefix)
  if (prefixWidth + 4 > width) {
    // The label alone fills the row: keep it readable and put the value on the
    // following lines under the content column.
    const lines = [fit(marker + color.textDim(safeLabel), width)]
    for (const part of hardWrap(value, Math.max(1, width - 2))) {
      lines.push(fit('  ' + valueInk(part), width))
    }
    return lines
  }
  const valueWidth = Math.max(1, width - 2 - prefixWidth)
  const parts = hardWrap(value, valueWidth)
  const lines: string[] = []
  for (let index = 0; index < parts.length; index += 1) {
    const text = parts[index] ?? ''
    if (index === 0) lines.push(fit(marker + color.textDim(prefix) + valueInk(text), width))
    else lines.push(fit('  ' + ' '.repeat(prefixWidth) + valueInk(text), width))
  }
  return lines
}

/** Split one string into cell-accurate chunks (hard split where needed). */
function hardWrap(text: string, width: number): string[] {
  const out: string[] = []
  let current = ''
  for (const word of sanitizedPhysicalLine(text).split(' ').filter(part => part !== '')) {
    let rest = word
    while (visibleWidth(rest) > Math.max(1, width)) {
      if (current !== '') {
        out.push(current)
        current = ''
      }
      let take = 0
      while (take < rest.length && visibleWidth(rest.slice(0, take + 1)) <= width) take += 1
      if (take === 0) take = 1
      out.push(rest.slice(0, take))
      rest = rest.slice(take)
    }
    const candidate = current === '' ? rest : `${current} ${rest}`
    if (visibleWidth(candidate) <= width) {
      current = candidate
      continue
    }
    if (current !== '') out.push(current)
    current = rest
  }
  if (current !== '') out.push(current)
  return out.length === 0 ? [''] : out
}

/** One painted form row with its absolute content-line range. */
export interface McpFormPaintedRow {
  readonly row: McpFormRow
  /** The FIRST content line of this field (absolute; the page applies offset). */
  readonly line: number
  /** The last content line of this field (absolute). */
  readonly lineEnd: number
}

/** Render the form body (no Action Bar) at one width/row grant. */
export function renderMcpConfigForm(
  editor: McpEditorSnapshot,
  width: number,
  rows: number,
  focusIndex: number,
  offset: number,
  formOf: (field: 'env' | 'headers', key: string) => 'reference' | 'literal' = (_field, _key) => 'reference',
  keyRemovable: (field: 'env' | 'headers', key: string) => boolean = (_field, _key) => true,
): { readonly lines: string[]; readonly painted: readonly McpFormPaintedRow[]; readonly maxOffset: number; readonly focusedContentRow: number } {
  const formRows = mcpFormRows(editor, formOf, keyRemovable)
  const content: { readonly text: string; readonly row?: McpFormRow; readonly blockStart: number }[] = []
  let lastGroup: McpFormGroup | undefined
  for (const row of formRows) {
    if (row.group !== lastGroup) {
      lastGroup = row.group
      content.push({ text: color.textMuted(sanitizedPhysicalLine(row.group)), blockStart: content.length })
    }
    const focused = formRows[focusIndex]?.id === row.id
    const marker = focused ? color.textStrong('> ', 'primary') : '  '
    // The marker/label ink is chosen per row; long values wrap with a hanging
    // indent under the value column.
    const block = wrapFieldLines(marker, row.label, row.value, width, (text) =>
      focused ? color.textStrong(text, 'primary') : color.text(text))
    const blockStart = content.length
    const first = block[0] ?? ''
    content.push({ text: first, row, blockStart })
    for (let index = 1; index < block.length; index += 1) {
      content.push({ text: block[index] ?? '', row, blockStart })
    }
  }
  const viewport = Math.max(1, rows)
  const maxOffset = Math.max(0, content.length - viewport)
  const focusedRowId = formRows[focusIndex]?.id
  const focusedContentRow = content.findIndex(entry => entry.row?.id === focusedRowId)
  const clamped = Math.min(Math.max(0, offset), maxOffset)
  const lines: string[] = []
  const painted: McpFormPaintedRow[] = []
  const paintedById = new Map<string, { line: number; lineEnd: number }>()
  for (let index = 0; index < viewport; index += 1) {
    const entry = content[clamped + index]
    if (entry === undefined) {
      lines.push(fit('', width))
      continue
    }
    lines.push(fit(entry.text, width))
    if (entry.row !== undefined) {
      const existing = paintedById.get(entry.row.id)
      const absolute = clamped + index
      if (existing === undefined) paintedById.set(entry.row.id, { line: entry.blockStart, lineEnd: absolute })
      else paintedById.set(entry.row.id, { line: existing.line, lineEnd: absolute })
    }
  }
  for (const row of formRows) {
    const range = paintedById.get(row.id)
    if (range !== undefined) painted.push({ row, line: range.line, lineEnd: range.lineEnd })
  }
  return { lines, painted, maxOffset, focusedContentRow }
}

/** The one-line form status sentence (never a secret). */
export function mcpFormStatusText(editor: McpEditorSnapshot, statusText: string | undefined): string {
  if (statusText !== undefined) return statusText
  if (editor.issues.length > 0) return `${editor.issues[0]?.message ?? 'invalid draft'}`
  return editor.dirty ? 'Unsaved changes' : 'No changes'
}
