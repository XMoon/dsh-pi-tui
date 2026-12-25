/**
 * Raw TSP wire observation for a Supervisor-owned tui-test Client terminal.
 *
 * The packed Client runs the real TSP renderer against its real process tty.
 * The test-side pane is the terminal itself: this module advertises the Tern
 * capabilities the SDK needs and reads the emitted frames from the terminal's
 * asciicast recording. The Supervisor sends the matching frame acks through
 * the terminal input, exactly as a real pane acknowledges frames under the
 * SDK's credit flow.
 *
 * @module split-process-tsp-pane
 */

import { readFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

/** The `hello` reply the scripted Split TSP pane sends for the SDK handshake. */
export const SPLIT_TSP_PANE_HELLO = {
  r: 'hello',
  v: 1,
  term: 'tern',
  ver: '0.6.2',
  kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool'],
  features: ['flow', 'styles'],
  apc: 65536,
  credits: 2,
  cols: 120,
  cell: { w: 8, h: 17 },
  dark: true,
  reduceMotion: false,
  hour12: false,
}

/**
 * Incremental reader of one terminal's asciicast output. `read()` returns the
 * newly completed TSP frames in wire order; a partial cast line or partial
 * TSP message stays buffered for the next call.
 */
export function createSplitTspWireReader() {
  let castOffset = 0
  let lineBuffer = ''
  let textBuffer = ''
  const decoder = new StringDecoder('utf8')

  return {
    read(castPath) {
      const bytes = readFileSync(castPath)
      if (bytes.length > castOffset) {
        lineBuffer += decoder.write(bytes.subarray(castOffset))
        castOffset = bytes.length
      }
      for (;;) {
        const newline = lineBuffer.indexOf('\n')
        if (newline < 0) break
        const line = lineBuffer.slice(0, newline)
        lineBuffer = lineBuffer.slice(newline + 1)
        if (line === '') continue
        const event = JSON.parse(line)
        if (Array.isArray(event) && event[1] === 'o' && typeof event[2] === 'string') {
          textBuffer += event[2]
        }
      }
      const frames = []
      const marker = '\u001b_tsp;'
      for (;;) {
        const start = textBuffer.indexOf(marker)
        if (start < 0) {
          // Keep only a possible partial marker suffix for the next read.
          let keep = 0
          for (let length = Math.min(marker.length - 1, textBuffer.length); length > 0; length -= 1) {
            if (marker.startsWith(textBuffer.slice(textBuffer.length - length))) {
              keep = length
              break
            }
          }
          textBuffer = textBuffer.slice(textBuffer.length - keep)
          break
        }
        if (start > 0) textBuffer = textBuffer.slice(start)
        const end = textBuffer.indexOf('\u001b\\', marker.length)
        if (end < 0) break
        const payload = textBuffer.slice(marker.length, end)
        textBuffer = textBuffer.slice(end + 2)
        const semicolon = payload.indexOf(';')
        if (semicolon < 0 || payload.slice(0, semicolon) !== 'f') continue
        const body = payload.slice(semicolon + 1)
        if (!body.startsWith('{')) {
          throw new Error('split TSP pane: chunked TSP messages are not supported')
        }
        frames.push(JSON.parse(body))
      }
      return frames
    },
  }
}
