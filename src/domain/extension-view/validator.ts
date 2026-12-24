/**
 * Structural validation and sanitized cloning for the public ExtensionView
 * tree. The validator is total: hostile getters, proxies, cycles, BigInt or
 * toJSON spoofing never escape as thrown errors, and unknown properties are
 * never read or copied into the sanitized clone.
 *
 * This neutral runtime module is shared by the extension boundary and the
 * Host companion-panel contract; it imports only the public view types.
 * @module @xmoon76/dsh-pi-tui/domain/extension-view/validator
 */

import type { ExtensionView, StyledSpan } from '../../extension/public-types.ts'

export type ExtensionViewValidationResult =
  | { readonly ok: true; readonly view: ExtensionView }
  | { readonly ok: false; readonly reason: string }

export const MAX_EXTENSION_VIEW_DEPTH = 24
export const MAX_EXTENSION_VIEW_NODES = 2048
export const MAX_EXTENSION_VIEW_BYTES = 128 * 1024

const VALID_SPAN_TONES: ReadonlySet<NonNullable<StyledSpan['tone']>> = new Set([
  'primary', 'accent', 'text', 'textStrong', 'textDim', 'textMuted',
  'border', 'success', 'warning', 'error', 'roleUser', 'shellMode',
])
const VALID_SPAN_EMPHASES: ReadonlySet<NonNullable<StyledSpan['emphasis']>> = new Set([
  'normal', 'strong', 'dim', 'italic',
])

function safeValidationReason(error: unknown): string {
  try {
    if (error instanceof Error && typeof error.message === 'string' && error.message !== '') return error.message
    return String(error)
  } catch {
    return 'invalid ExtensionView'
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    throw new Error(`${label} must not define toJSON()`)
  }
  return value as Record<string, unknown>
}

function isAllowed<T extends string>(value: unknown, allowed: ReadonlySet<T>): value is T {
  return typeof value === 'string' && allowed.has(value as T)
}

function requireInteger(value: unknown, label: string, min: number, max?: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || (max !== undefined && value > max)) {
    throw new Error(`${label} must be an integer${max === undefined ? ` >= ${min}` : ` in ${min}..${max}`}`)
  }
  return value
}

function requireNonNegativeNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a finite number >= 0`)
  }
  return value
}

function validateStyledSpans(raw: unknown): StyledSpan[] {
  if (!Array.isArray(raw)) throw new Error('text.spans must be an array')
  const spans: StyledSpan[] = []
  for (const item of raw) {
    const span = asRecord(item, 'StyledSpan')
    const text = span.text
    if (typeof text !== 'string') throw new Error('StyledSpan.text must be a string')
    const tone = span.tone
    if (tone !== undefined && !isAllowed(tone, VALID_SPAN_TONES)) {
      throw new Error('StyledSpan.tone is not a valid tone')
    }
    const emphasis = span.emphasis
    if (emphasis !== undefined && !isAllowed(emphasis, VALID_SPAN_EMPHASES)) {
      throw new Error('StyledSpan.emphasis is not a valid emphasis')
    }
    spans.push({
      text,
      ...(tone === undefined ? {} : { tone }),
      ...(emphasis === undefined ? {} : { emphasis }),
    })
  }
  return spans
}

interface WalkState {
  visited: number
}

function validateNode(
  raw: unknown,
  depth: number,
  ancestors: WeakSet<object>,
  state: WalkState,
): ExtensionView {
  if (depth > MAX_EXTENSION_VIEW_DEPTH) {
    throw new Error(`ExtensionView depth exceeds ${MAX_EXTENSION_VIEW_DEPTH}`)
  }
  const node = asRecord(raw, 'ExtensionView node')
  if (ancestors.has(node)) throw new Error('circular ExtensionView reference')
  state.visited += 1
  if (state.visited > MAX_EXTENSION_VIEW_NODES) {
    throw new Error(`ExtensionView node count exceeds ${MAX_EXTENSION_VIEW_NODES}`)
  }
  ancestors.add(node)
  try {
    const kind = node.kind
    switch (kind) {
      case 'text': {
        const spans = validateStyledSpans(node.spans)
        const wrap = node.wrap
        if (wrap !== undefined && typeof wrap !== 'boolean') {
          throw new Error('text.wrap must be a boolean')
        }
        return { kind: 'text', spans, ...(wrap === undefined ? {} : { wrap }) }
      }
      case 'markdown': {
        const markdown = node.markdown
        if (typeof markdown !== 'string') throw new Error('markdown.markdown must be a string')
        return { kind: 'markdown', markdown }
      }
      case 'spacer': {
        const rows = requireInteger(node.rows, 'spacer.rows', 0, 200)
        return { kind: 'spacer', rows }
      }
      case 'stack': {
        const direction = node.direction
        if (direction !== 'vertical' && direction !== 'horizontal') {
          throw new Error('stack.direction must be "vertical" or "horizontal"')
        }
        const rawChildren = node.children
        if (!Array.isArray(rawChildren)) throw new Error('stack.children must be an array')
        const children: ExtensionView[] = []
        for (const child of rawChildren) {
          children.push(validateNode(child, depth + 1, ancestors, state))
        }
        const gap = node.gap
        const basis = node.basis
        const grow = node.grow
        const shrink = node.shrink
        return {
          kind: 'stack',
          direction,
          children,
          ...(gap === undefined ? {} : { gap: requireInteger(gap, 'stack.gap', 0, 50) }),
          ...(basis === undefined ? {} : { basis: requireNonNegativeNumber(basis, 'stack.basis') }),
          ...(grow === undefined ? {} : { grow: requireNonNegativeNumber(grow, 'stack.grow') }),
          ...(shrink === undefined ? {} : { shrink: requireNonNegativeNumber(shrink, 'stack.shrink') }),
        }
      }
      case 'frame': {
        const rawChild = node.child
        const child = rawChild === undefined ? undefined : validateNode(rawChild, depth + 1, ancestors, state)
        const width = node.width
        return {
          kind: 'frame',
          ...(child === undefined ? {} : { child }),
          ...(width === undefined ? {} : { width: requireInteger(width, 'frame.width', 1) }),
        }
      }
      case 'rows': {
        const rawRows = node.rows
        if (!Array.isArray(rawRows)) throw new Error('rows.rows must be an array')
        const rows: ExtensionView[] = []
        for (const child of rawRows) {
          rows.push(validateNode(child, depth + 1, ancestors, state))
        }
        const maxRows = node.maxRows
        return {
          kind: 'rows',
          rows,
          ...(maxRows === undefined ? {} : { maxRows: requireInteger(maxRows, 'rows.maxRows', 0) }),
        }
      }
      default:
        throw new Error('unsupported ExtensionView kind')
    }
  } finally {
    ancestors.delete(node)
  }
}

export function validateExtensionView(view: unknown): ExtensionViewValidationResult {
  try {
    const sanitized = validateNode(view, 0, new WeakSet<object>(), { visited: 0 })
    const serialized = JSON.stringify(sanitized)
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_EXTENSION_VIEW_BYTES) {
      return { ok: false, reason: `ExtensionView exceeds ${MAX_EXTENSION_VIEW_BYTES} UTF-8 bytes` }
    }
    return { ok: true, view: sanitized }
  } catch (error) {
    return { ok: false, reason: safeValidationReason(error) }
  }
}
