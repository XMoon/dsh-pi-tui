/**
 * Pointer/input protocol classification helpers shared by the TUI surface:
 * mouse wheel/motion decoding, gesture retirement, and viewer back identity.
 * Owned by the TUI surface (`src/tui-app.ts` facade).
 * @module @xmoon76/dsh-pi-tui/tui/app/pointer-gesture
 */

import { isKeyRelease, isKeyRepeat } from '@xmoon76/pi-tui'

/** SGR mouse reports (press/drag/release/wheel) — the alt screen owns them. */
export const MOUSE_SEQUENCE = /^\x1b\[<\d+;\d+;\d+[Mm]$/

/**
 * Decode one SGR/legacy mouse WHEEL report into a 0-based cell and the signed
 * wheel step. Shared by the Approval sheet and the active Question body;
 * `undefined` for every non-wheel mouse chunk, so press/release keep flowing
 * to the alt screen's own click machinery.
 */
export function parseModalWheel(data: string): { x: number; y: number; direction: -1 | 1 } | undefined {
  const sgr = /^\x1b\[<(\d+);(\d+);(\d+)[Mm]$/.exec(data)
  if (sgr !== null) {
    const button = Number.parseInt(sgr[1]!, 10)
    if ((button & 64) === 0) return undefined
    const direction = button & 3
    if (direction !== 0 && direction !== 1) return undefined
    return {
      x: Number.parseInt(sgr[2]!, 10) - 1,
      y: Number.parseInt(sgr[3]!, 10) - 1,
      direction: direction === 0 ? -1 : 1,
    }
  }
  if (data.length === 6 && data.startsWith('\x1b[M')) {
    const button = data.charCodeAt(3) - 32
    if ((button & 64) === 0) return undefined
    const direction = button & 3
    if (direction !== 0 && direction !== 1) return undefined
    return {
      x: data.charCodeAt(4) - 33,
      y: data.charCodeAt(5) - 33,
      direction: direction === 0 ? -1 : 1,
    }
  }
  return undefined
}

/**
 * Decode one SGR mouse report's button number and release flag — the SAME
 * grammar the fork's alt screen decodes (legacy X10 chunks are consumed by
 * the fork without ever being decoded, so they carry no gesture semantics
 * here and retire like any unknown protocol chunk); undefined for non-mouse
 * input.
 */
export function mouseChunkKind(data: string): {
  readonly button: number
  readonly release: boolean
  readonly x: number
  readonly y: number
} | undefined {
  const sgr = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data)
  if (sgr === null) return undefined
  return {
    button: Number.parseInt(sgr[1]!, 10),
    release: sgr[4] === 'm',
    x: Number.parseInt(sgr[2]!, 10) - 1,
    y: Number.parseInt(sgr[3]!, 10) - 1,
  }
}

/**
 * Whether one mouse report retires a pending same-cell press gesture. The
 * fork's click synthesis accepts a primary release (button 0) AND the
 * release of the pressed button as encoded by several terminals (button 3)
 * — both must COMPLETE the pending gesture, never retire it (a narrower
 * classification would break the fork's own supported release path). Wheel
 * and drag/motion reports and any other button's press/release are
 * intervening input.
 */
export function retiresPointerGesture(chunk: { readonly button: number; readonly release: boolean }): boolean {
  if ((chunk.button & 64) !== 0 || (chunk.button & 32) !== 0) return true
  if (chunk.release) return chunk.button !== 0 && chunk.button !== 3
  return chunk.button !== 0
}

/**
 * Whether one raw chunk is terminal PROTOCOL rather than user text: an SGR or
 * legacy mouse report, a terminal focus report (CSI ? 1004 `ESC[I` / `ESC[O`),
 * or a Kitty key release/repeat artifact. Bracketed PASTE is deliberately NOT
 * protocol here: it carries user text and the focused component keeps owning
 * its paste parsing exactly as before.
 *
 * Phase 3A / PR-B uses this to keep the optional seat tenant a KEY consumer:
 * the host's own protocol classification decides what a tenant never receives,
 * and a chunk the host does not classify is never withheld from it.
 */
export function isProtocolInputChunk(data: string): boolean {
  return MOUSE_SEQUENCE.test(data)
    || (data.length === 6 && data.startsWith('\x1b[M'))
    || data === '\x1b[I' || data === '\x1b[O'
    || isKeyRelease(data) || isKeyRepeat(data)
}

/** The gesture hit id of the pinned viewer subject bar's `‹ back` affordance. */
export const VIEWER_BACK_HIT = 'back'

/** The stable owner identity of one PAINTED `‹ back` band: a child switch, a
 *  viewer reopen or an exit bumps the generation, so a press can never
 *  transfer to a different viewer (viewer UX plan §6.2). */
export function viewerBackOwnerId(back: { subjectId: string; generation: number }): string {
  return `viewer-back:${back.subjectId}:${back.generation}`
}
