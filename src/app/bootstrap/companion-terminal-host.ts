/**
 * The Tier-Light companion terminal host: a thin composition-zone wrapper
 * around the existing raw-TTY `runTerminalAttach` primitive.
 *
 * The host owns only the exit-code projection and the single-line stderr
 * report. It never closes the Host terminal process — leaving the pane detaches
 * the local stream and restores the physical terminal.
 *
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/companion-terminal-host
 */

import type { WebTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { TerminalPort } from '../../runtime/terminal-port.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type { CompanionOpenRouter, CompanionTargetSpec } from '../companion/open-router.ts'
import type {
  SessionHubTerminalAttachOutcome,
  SessionHubTerminalAttachResult,
} from '../surface/session-hub-presentation-port.ts'
import {
  runTerminalAttach,
  type TerminalAttachInput,
  type TerminalAttachOutput,
  type TerminalAttachResult,
} from '../../tui/terminal/attach-session.ts'

export interface CompanionTerminalHostOptions {
  readonly port: TerminalPort
  readonly sessionId: string
  readonly terminalId: WebTerminalId
  readonly signal?: AbortSignal
  readonly stdin?: TerminalAttachInput
  readonly stdout?: TerminalAttachOutput
  readonly stderr?: { write(text: string): unknown }
}

function singleLineError(value: unknown): string {
  return safeErrorMessage(value).replace(/[\r\n]+/gu, ' ').trim()
}

function failedAttachMessage(result: TerminalAttachResult): string {
  switch (result.reason) {
    case 'not-tty':
      return 'Attaching a terminal requires an interactive TTY.'
    case 'exited':
      return result.error ?? result.info?.error ?? 'terminal process failed'
    case 'carrier-lost':
      return result.error ?? 'terminal connection lost'
    case 'input-overflow':
      return 'terminal input exceeded the Host flow-control window'
    case 'detached':
      return 'terminal detached'
  }
}

function toSessionHubAttachResult(result: TerminalAttachResult): SessionHubTerminalAttachResult {
  switch (result.reason) {
    case 'not-tty':
      return { reason: 'not-tty' }
    case 'detached':
      return { reason: 'detached', ...(result.info === undefined ? {} : { info: result.info }) }
    case 'exited':
      return {
        reason: 'exited',
        ...(result.info === undefined ? {} : { info: result.info }),
        ...(result.error === undefined ? {} : { error: result.error }),
      }
    case 'carrier-lost':
      return { reason: 'carrier-lost', ...(result.error === undefined ? {} : { error: result.error }) }
    case 'input-overflow':
      return { reason: 'input-overflow' }
  }
}

export interface SessionHubTerminalAttachOptions {
  readonly activeParentSessionId: () => string | undefined
  readonly runExclusive: <T>(
    run: () => Promise<T>,
  ) => Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }>
  readonly runAttach: (sessionId: string, terminalId: WebTerminalId) => Promise<TerminalAttachResult>
  readonly router: CompanionOpenRouter
}

/** The Session Hub terminal attach seam over the shared companion router. */
export function createSessionHubTerminalAttach(
  options: SessionHubTerminalAttachOptions,
): (
  sessionId: string,
  terminalId: WebTerminalId,
  specOptions?: { readonly forceFullscreen?: boolean; readonly title?: string },
) => Promise<SessionHubTerminalAttachOutcome> {
  return async (sessionId, terminalId, specOptions) => {
    if (options.activeParentSessionId() !== sessionId) {
      return { kind: 'pane', result: { kind: 'deduped-in-flight' } }
    }
    let fullscreenOutcome:
      | { readonly ok: true; readonly value: SessionHubTerminalAttachResult }
      | { readonly ok: false }
      | undefined
    let skippedStale = false
    const spec: CompanionTargetSpec = {
      targetKey: `terminal:${sessionId}:${terminalId}`,
      panelId: 'terminal',
      slotClass: 'interactive',
      title: specOptions?.title ?? 'Terminal',
      payload: { kind: 'terminal', sessionId, terminalId },
      openFullscreen: async () => {
        if (options.activeParentSessionId() !== sessionId) {
          skippedStale = true
          return
        }
        const outcome = await options.runExclusive(() => options.runAttach(sessionId, terminalId))
        fullscreenOutcome = outcome.ok
          ? { ok: true, value: toSessionHubAttachResult(outcome.value) }
          : outcome
      },
    }
    const result = await options.router.open(spec, { forceFullscreen: specOptions?.forceFullscreen })
    if (skippedStale) {
      return { kind: 'pane', result: { kind: 'deduped-in-flight' } }
    }
    if (result.kind === 'opened-fullscreen') {
      if (fullscreenOutcome === undefined) {
        throw new Error('companion terminal opened fullscreen without attaching')
      }
      return { kind: 'fullscreen', outcome: fullscreenOutcome }
    }
    return { kind: 'pane', result }
  }
}

export async function runCompanionTerminalHost(options: CompanionTerminalHostOptions): Promise<number> {
  const stderr = options.stderr ?? process.stderr
  const stdin = options.stdin ?? process.stdin
  const stdout = options.stdout ?? process.stdout
  const attachAbort = new AbortController()
  const eofSource = stdin as unknown as {
    on(event: 'end' | 'close', listener: () => void): unknown
    off(event: 'end' | 'close', listener: () => void): unknown
  }
  const onAbort = (): void => {
    if (!attachAbort.signal.aborted) attachAbort.abort()
  }
  const onStdinEnd = (): void => { onAbort() }
  if (options.signal?.aborted === true) attachAbort.abort(options.signal.reason)
  else options.signal?.addEventListener('abort', onAbort, { once: true })
  eofSource.on('end', onStdinEnd)
  eofSource.on('close', onStdinEnd)
  let result: TerminalAttachResult
  try {
    result = await runTerminalAttach({
      port: options.port,
      sessionId: options.sessionId,
      terminalId: options.terminalId,
      signal: attachAbort.signal,
      stdin,
      stdout,
    })
  } finally {
    eofSource.off('end', onStdinEnd)
    eofSource.off('close', onStdinEnd)
    options.signal?.removeEventListener('abort', onAbort)
  }
  if (result.reason === 'detached') return 0
  if (result.reason === 'exited' && result.info?.state !== 'failed') return 0
  stderr.write(`companion terminal failed: ${singleLineError(failedAttachMessage(result))}\n`)
  return 1
}
