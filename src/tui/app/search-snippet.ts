/**
 * Transcript-search source labels, safe snippet projection helpers and target
 * identity comparison. Owned by the TUI surface (`src/tui-app.ts` facade).
 * @module @xmoon76/dsh-pi-tui/tui/app/search-snippet
 */

import { getGraphemeSegmenter } from '@xmoon76/pi-tui'
import { transcriptSearchSourceKey, type TranscriptMessage, type TranscriptSearchMatch } from '../../transcript.ts'
import type { TranscriptSearchPresentationTarget } from './types.ts'

/** The static Source-only source-kind label of one semantic target. Never a
 * user string: the label only names the source vocabulary the match came
 * from. */
export function searchSourceLabel(source: TranscriptSearchMatch['source'], message: TranscriptMessage): string {
  switch (source.kind) {
    case 'message':
      switch (message.kind) {
        case 'assistant': return 'Assistant text'
        case 'user': return 'User text'
        case 'thinking': return 'Thinking text'
        default: return 'Message source'
      }
    case 'tool-field':
      return source.field === 'name' ? 'Tool name' : source.field === 'args' ? 'Tool arguments' : 'Tool result'
    case 'command-field':
      return source.field === 'name' ? 'Command name' : source.field === 'args' ? 'Command arguments' : 'Command outcome'
    case 'subcall-field':
      return source.field === 'name' ? 'Subcall name' : source.field === 'args' ? 'Subcall arguments' : 'Subcall result'
    case 'workflow-run': return 'Workflow run'
    case 'workflow-phase': return 'Workflow phase'
    case 'workflow-member': return 'Workflow member'
    case 'assistant-deliverable':
      return source.field === 'path' ? 'Delivered file path' : 'Delivered file description'
  }
}

/** A snippet may leak nothing the card did not paint. Control/escape bytes
 * (other than the whitespace a single display row folds) disqualify the whole
 * snippet, and so does URL/path shaped context: ANY path separator (POSIX `/`,
 * Windows `\`, UNC or a `C:relative` drive-qualified path), a URL authority
 * (host:port, `localhost`, a dotted host, IPv4/IPv6), `www.`, a dotted
 * file/domain-like token or HTML-ish markup.
 * Deliberately conservative — a twelve-grapheme window can split a
 * destination, so a partial match is never evidence that the rest is safe —
 * and the display boundary outranks showing a snippet on every row. */
const UNSAFE_SOURCE_SNIPPET = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u
const UNSAFE_SOURCE_SNIPPET_SHAPE =
  /[\\/]|www\.|<[A-Za-z][^>]*>|\b[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{2,}\b|\b[A-Za-z][A-Za-z0-9.-]*:\d{1,5}\b|\blocalhost\b|\[[0-9A-Fa-f:]+\]|\b\d{1,3}(?:\.\d{1,3}){3}\b|::|\b[A-Za-z]:(?=[^\s])/u

export function searchSourceSnippetTextIsSafe(text: string): boolean {
  if (text === '') return false
  if (UNSAFE_SOURCE_SNIPPET.test(text)) return false
  return !UNSAFE_SOURCE_SNIPPET_SHAPE.test(text)
}

/** Code-unit window used to locate the snippet's grapheme boundaries. The
 * context is at most `count` clusters, so a bounded window keeps the whole
 * message prefix/suffix out of memory; the loop only widens for pathological
 * giant clusters. */
const SNIPPET_CONTEXT_WINDOW = 256

/** Up to `count` grapheme clusters immediately before `offset`, so a snippet
 * never starts inside a combining/ZWJ cluster. */
export function snippetStartBefore(text: string, offset: number, count: number): number {
  let window = SNIPPET_CONTEXT_WINDOW
  while (true) {
    const from = Math.max(0, offset - window)
    const starts: number[] = []
    for (const segment of getGraphemeSegmenter().segment(text.slice(from, offset))) starts.push(from + segment.index)
    if (starts.length >= count + 1) return starts[starts.length - count]!
    // A window cut can split the FIRST cluster, so a short window is not
    // trusted; the document start is the only exact fallback.
    if (from === 0) return 0
    window *= 2
  }
}

/** Up to `count` grapheme clusters immediately after `offset`. */
export function snippetEndAfter(text: string, offset: number, count: number): number {
  let window = SNIPPET_CONTEXT_WINDOW
  while (true) {
    const to = Math.min(text.length, offset + window)
    const starts: number[] = []
    for (const segment of getGraphemeSegmenter().segment(text.slice(offset, to))) starts.push(offset + segment.index)
    // A window cut can only truncate the LAST cluster's end; its start stays
    // exact, so `starts[count]` is a real boundary whenever it exists.
    if (starts.length >= count + 1) return starts[count]!
    if (to === text.length) return text.length
    window *= 2
  }
}

/** The safety guard's token expansion is bounded: a longer unbroken token is
 * not a readable destination fragment, so the snippet is omitted instead of
 * slicing/regex-testing a message-length token. */
const SNIPPET_GUARD_TOKEN_MAX = 512

/** A snippet is a display nicety, never a reason to walk a huge source: above
 * this source length the notice stays label-only. */
export const SNIPPET_MAX_SOURCE_LENGTH = 200_000

/** The start of the whitespace-delimited token that owns `offset`, or
 * `undefined` when the token exceeds {@link SNIPPET_GUARD_TOKEN_MAX}. The
 * DISPLAY stays a grapheme window, but the safety guard must see the complete
 * token: a twelve-grapheme window can split an address/URL/path into a
 * fragment (`127.0.0.1` -> `.0.0.1`) that no shape rule would recognize. */
export function snippetTokenStart(text: string, offset: number): number | undefined {
  let start = offset
  let walked = 0
  while (start > 0 && !/\s/u.test(text[start - 1]!)) {
    start -= 1
    walked += 1
    if (walked > SNIPPET_GUARD_TOKEN_MAX) return undefined
  }
  return start
}

/** The end (exclusive) of the whitespace-delimited token that owns `offset`,
 * or `undefined` when it exceeds {@link SNIPPET_GUARD_TOKEN_MAX}. */
export function snippetTokenEnd(text: string, offset: number): number | undefined {
  let end = offset
  let walked = 0
  while (end < text.length && !/\s/u.test(text[end]!)) {
    end += 1
    walked += 1
    if (walked > SNIPPET_GUARD_TOKEN_MAX) return undefined
  }
  return end
}

/** Whether two search targets denote the SAME semantic navigation: the query,
 * the stable match identity (id + ordinals + source key) and the resolved card
 * object. Object reference is deliberately NOT the authority — the runner
 * builds a fresh target per projection commit, and a reference compare would
 * re-grant a user-collapsed reveal on every passive repaint. */
export function sameSearchTarget(left: TranscriptSearchPresentationTarget | undefined, right: TranscriptSearchPresentationTarget | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  if (left.query !== right.query || left.message !== right.message) return false
  if (left.match.id !== right.match.id || left.match.turn !== right.match.turn) return false
  if (left.match.occurrence !== right.match.occurrence || left.match.sourceOccurrence !== right.match.sourceOccurrence) return false
  const leftRange = left.match.normalizedSourceRange
  const rightRange = right.match.normalizedSourceRange
  if (leftRange === undefined || rightRange === undefined) {
    if (leftRange !== rightRange) return false
  } else if (leftRange.start !== rightRange.start || leftRange.end !== rightRange.end) {
    return false
  }
  return transcriptSearchSourceKey(left.match.source) === transcriptSearchSourceKey(right.match.source)
}
