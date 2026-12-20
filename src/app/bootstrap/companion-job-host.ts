/**
 * The Tier-Inspector companion Job host: a standalone alt-screen shell over
 * the existing `JobInspectorPanel` and `JobObservationPort`.
 *
 * It skips `TuiApp`, the Composer, the Cordis Loader and the full Session
 * Client graph. The shell owns only the screen lease, transient notice, copy
 * settlement and the job observer lifetime; the Host `jobController` remains
 * the sole Job authority.
 *
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/companion-job-host
 */

import { ProcessTerminal, TuiAltScreen, matchesKey, type Terminal } from '@xmoon76/pi-tui'
import { isActiveJobStatus } from '../../domain/task/browser.ts'
import type { JobObservationPort } from '../../runtime/job-observation-port.ts'
import { createDiag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runOwned } from '../../runtime/process/tasks.ts'
import {
  COMPANION_JOB_EXIT_KEY,
  COMPANION_JOB_FIND_KEY,
  COMPANION_JOB_FIND_LABEL,
} from '../../tui/keybindings/hints.ts'
import {
  JobInspectorPanel,
  type JobCopyUnavailable,
} from '../../tui/panels/job-inspector-panel.ts'
import { setTheme } from '../../tui/theme/runtime.ts'
import { createClientActions } from '../surface/client-actions.ts'
import { jobStopNotice, type JobInspectorState } from '../surface/task-runtime.ts'

export interface CompanionJobHostOptions {
  readonly sessionId: string
  readonly jobId: string
  readonly opening?: {
    readonly kind: string
    readonly label: string
    readonly status: string
  }
  readonly theme?: 'dark' | 'light'
  readonly jobObservation: JobObservationPort
  readonly signal?: AbortSignal
  /** Test/composition seam over `ProcessTerminal`; production omits it. */
  readonly terminal?: Terminal
  /** Explicit TTY admission for headless hosts with an injected terminal. */
  readonly isTTY?: boolean
  /** Composition seam over `process.stdin`; production omits it. */
  readonly stdin?: {
    readonly isTTY?: boolean
    on(event: 'end' | 'close', listener: () => void): unknown
    off(event: 'end' | 'close', listener: () => void): unknown
  }
  readonly stderr?: { write(text: string): unknown }
}

const COPY_UNAVAILABLE_NOTICE: Record<JobCopyUnavailable, string> = {
  'output-empty': 'Nothing to copy',
  'output-unavailable': 'Output unavailable',
  'command-unavailable': 'Command unavailable',
}

const NOTICE_DURATION_MS = 8000

export async function runCompanionJobHost(options: CompanionJobHostOptions): Promise<number> {
  const stderr = options.stderr ?? process.stderr
  const stdin = options.stdin ?? process.stdin
  const isTTY = options.isTTY ?? (stdin.isTTY === true && process.stdout.isTTY === true)
  if (!isTTY) {
    stderr.write('companion job view requires an interactive TTY\n')
    return 1
  }
  if (options.signal?.aborted) return 0
  if (options.theme === 'dark' || options.theme === 'light') setTheme(options.theme)

  const terminal = options.terminal ?? new ProcessTerminal()
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const clientActions = createClientActions()
  let state: JobInspectorState = {
    opening: options.opening === undefined
      ? { jobId: options.jobId, kind: '', label: options.jobId, status: '' }
      : {
          jobId: options.jobId,
          kind: options.opening.kind,
          label: options.opening.label,
          status: options.opening.status,
        },
  }

  let closed = false
  let finish!: (code: number) => void
  const finished = new Promise<number>(resolve => { finish = resolve })
  const close = (code: number): void => {
    if (closed) return
    closed = true
    finish(code)
  }

  let notice: { readonly text: string; readonly kind: 'info' | 'error' } | undefined
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  let screen: TuiAltScreen | undefined
  let nativeCopyOnSelect = true
  const setNotice = (next: { readonly text: string; readonly kind: 'info' | 'error' } | undefined): void => {
    if (closed) return
    notice = next
    if (noticeTimer !== undefined) {
      clearTimeout(noticeTimer)
      noticeTimer = undefined
    }
    if (next !== undefined) {
      noticeTimer = setTimeout(() => {
        noticeTimer = undefined
        notice = undefined
        screen?.requestRender()
      }, NOTICE_DURATION_MS)
    }
    screen?.requestRender()
  }

  const panel = new JobInspectorPanel(state, {
    rows: () => terminal.rows,
    columns: () => terminal.columns,
    requestRender: () => { screen?.requestRender() },
    notice: () => notice,
    onClose: () => { close(0) },
    canStop: () => isActiveJobStatus(state.observed?.status ?? state.opening.status),
    onStop: () => {
      if (closed || !isActiveJobStatus(state.observed?.status ?? state.opening.status)) return
      const label = state.observed?.label || state.opening.label
      runOwned('companion job stop', () => options.jobObservation.stop(options.sessionId, options.jobId), {
        diag,
        sessionId: () => options.sessionId,
        onResult: (outcome) => {
          if (!closed) {
            const stopNotice = jobStopNotice(outcome, label)
            setNotice({ text: stopNotice.message, kind: stopNotice.level })
          }
        },
        onError: (error) => {
          if (!closed) setNotice({ text: `could not stop ${label}: ${safeErrorMessage(error)}`, kind: 'error' })
        },
      })
    },
    onCopy: (request) => {
      if (closed) return
      const unavailable = request.unavailable
      if (unavailable !== undefined) {
        setNotice({ text: COPY_UNAVAILABLE_NOTICE[unavailable], kind: 'info' })
        return
      }
      runOwned('job copy', () => clientActions.copySelection(request.text), {
        diag,
        onResult: (ok) => {
          if (!closed) setNotice({ text: ok ? 'Copy sent' : 'Copy failed', kind: ok ? 'info' : 'error' })
        },
        onError: () => {
          if (!closed) setNotice({ text: 'Copy failed', kind: 'error' })
        },
      })
    },
    paintedBox: component => screen?.getPaintedBox(component),
    isFindKey: data => matchesKey(data, COMPANION_JOB_FIND_KEY),
    findHint: () => COMPANION_JOB_FIND_LABEL,
    setNativeCopyOnSelect: enabled => screen?.setCopyOnSelect(enabled ? nativeCopyOnSelect : false),
    focusComponent: (component) => { screen?.setFocus(component) },
  })

  screen = new TuiAltScreen(terminal, undefined, undefined, {
    deferViewportListener: true,
    copySelection: clientActions.copySelection,
    onFramePainted: () => panel.onFramePainted(),
  })
  nativeCopyOnSelect = screen.getCopyOnSelect()
  screen.setLayoutRoot(panel)
  screen.addInputListener((data) => {
    if (matchesKey(data, COMPANION_JOB_EXIT_KEY)) {
      close(0)
      return { consume: true }
    }
    return undefined
  })
  screen.addInputListener((data) => {
    if (data === '\x1b[O') panel.onTerminalBlur()
    return undefined
  })
  screen.installViewportListener()

  const onAbort = (): void => { close(0) }
  const onStdinEnd = (): void => { close(0) }
  let started = false
  let closeObserver: () => void = () => {}
  try {
    screen.start()
    started = true
    screen.setFocus(panel)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    stdin.on('end', onStdinEnd)
    stdin.on('close', onStdinEnd)
    try {
      closeObserver = options.jobObservation.open(options.sessionId, options.jobId, (next) => {
        state = { ...state, observed: next }
        if (!closed) panel.update(state)
      })
    } catch (error) {
      state = { ...state, observationError: safeErrorMessage(error) }
      if (!closed) panel.update(state)
    }
    return await finished
  } finally {
    try {
      closeObserver()
    } finally {
      try {
        if (started) screen.stop({ preserveScreen: true })
      } finally {
        panel.dispose()
        if (noticeTimer !== undefined) {
          clearTimeout(noticeTimer)
          noticeTimer = undefined
        }
        options.signal?.removeEventListener('abort', onAbort)
        stdin.off('end', onStdinEnd)
        stdin.off('close', onStdinEnd)
        diag.dispose()
      }
    }
  }
}
