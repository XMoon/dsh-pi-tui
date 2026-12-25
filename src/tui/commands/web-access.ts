/**
 * The `/web` command (M5-W PR-C / PR-A): the ONE Client control entry of the
 * Split Host's official Web frontend.
 *
 * Two renderers, ONE business authority:
 *
 * ```text
 * PiTui    /web → the Settings registrar's typed deep link
 *                → `Settings · Host · Web UI` page (the SAME Settings lease)
 * TSP      /web → presentation.open(request)
 *                → request.readStatus()          one Host status read (no polling)
 *                → request.act(action)           one explicit user intent
 *                    Enable/Disable              SAME Host piTuiWebAccess.setEnabled
 *                    Open Browser / Copy Link    official authenticated URL,
 *                                                Client-local opener/clipboard ONLY
 *                → one authoritative status re-read → the menu is reprojected
 * ```
 *
 * The TSP presenter holds only its own local UI state and receives this
 * command's request; the PiTui page reaches the SAME `WebAccessPort` through
 * the Settings command owner. There is deliberately no PiTui overlay any more.
 *
 * It is a SESSIONLESS, LOCAL command: typing `/web` never creates a Session,
 * never submits a prompt, never starts a second Host and never changes the
 * default backend.
 *
 * @module tui/commands/web-access
 */

import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type {
  WebAccessActionId,
  WebAccessMenuHandle,
  WebAccessNotice,
  WebAccessPresentation,
  WebAccessReadOutcome,
} from '../../app/command/web-access-presentation.ts'
import type { RegisterOne, TuiCommandRunner } from '../../commands.ts'
import { openExternalUrl } from '../../client/url/open.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runOwned } from '../../runtime/process/tasks.ts'
import type { TuiApp } from '../../tui-app.ts'
import type { WebAccessPickerRequest } from '../tsp/web-access-picker.ts'

/** The exact Direct/unavailable statement (the command's own product copy). */
const DIRECT_UNSUPPORTED = 'Web frontend controls are available only in a Split Client.'

/**
 * The command's OWN runner face: only the members `/web` really uses, so the
 * handler can never reach another backend capability and a test drives the
 * command without a full runner.
 */
export interface WebAccessCommandRunner {
  readonly backendKind: TuiCommandRunner['backendKind']
  readonly webAccess: TuiCommandRunner['webAccess']
  /** The optional remote-access network status/login-link port (PR-1A): the
   *  TSP Details Host fact reads live reachability/address facts through it
   *  when the Host serves `piTuiRemoteAccess`; absent keeps the fallback. */
  readonly remoteAccess?: TuiCommandRunner['remoteAccess']
  readonly copyToClipboard: TuiCommandRunner['copyToClipboard']
  readonly diag: TuiCommandRunner['diag']
  readonly currentSessionId: TuiCommandRunner['currentSessionId']
}

export interface WebAccessCommandDeps {
  readonly runner: WebAccessCommandRunner
  /** The mounted PiTui surface, or `undefined` on a non-PiTui renderer. */
  readonly app: TuiApp | undefined
  /** The renderer-neutral notice sink (the same one the other commands use). */
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  readonly registerOne: RegisterOne
  /** PR-A: the ONE PiTui deep link into `Settings · Host · Web UI`. It takes
   *  the existing Settings lease (no second overlay) and resolves only after
   *  the page mounted on its first really-painted frame. */
  readonly openSettings: () => Promise<CommandResult>
  /** The TSP native presenter (absent on a PiTui/headless mount). */
  readonly webPresentation?: WebAccessPresentation | undefined
  /** The Client-local URL opener (production: the platform opener). */
  readonly openUrl?: (url: string) => void
}

export interface WebAccessCommands {
  registerWeb(): void
}

/** The visible progress statement of one admitted action. */
function pendingLabel(action: WebAccessActionId): string {
  switch (action) {
    case 'enable': return 'Enabling Web…'
    case 'disable': return 'Disabling Web…'
    case 'open-browser': return 'Opening browser…'
    case 'copy-link': return 'Copying link…'
  }
}

export function createWebAccessCommands(deps: WebAccessCommandDeps): WebAccessCommands {
  const { runner, registerOne } = deps
  /** The current menu authority: a newer `/web` supersedes the previous one. */
  let menuToken = 0
  let menu: WebAccessMenuHandle | undefined

  const registerWeb = (): void => {
    registerOne({
      name: 'web',
      description: 'Control the Split Host Web frontend (status, enable/disable, open, copy link)',
      handler: (): CommandResult | Promise<CommandResult> => {
        // PR-A: the PiTui renderer has NO Web overlay. `/web` is a TYPED DEEP
        // LINK into the ONE `Settings · Host · Web UI` page (Direct and Remote
        // alike: the page tells the truth about a Direct process, which owns
        // no Split Host frontend, and offers no runtime action).
        if (deps.app !== undefined && deps.webPresentation === undefined) {
          return deps.openSettings()
        }
        // TSP native presenter (and any non-PiTui mount): the EXISTING path is
        // unchanged, including the truthful Direct unsupported receipt.
        if (runner.backendKind !== 'remote') {
          deps.notify(DIRECT_UNSUPPORTED, 'error')
          return { kind: 'error', text: DIRECT_UNSUPPORTED }
        }
        const presentation: WebAccessPresentation | undefined = deps.webPresentation
        if (presentation === undefined) {
          const text = 'the Web frontend controls are unavailable in this renderer'
          deps.notify(text, 'error')
          return { kind: 'error', text }
        }
        openMenu(presentation)
        return { kind: 'success' }
      },
    })
  }

  /**
   * One status read as the command's read owner reports it, plus the Connection
   * generation captured BEFORE that read. A successful read binds the returned
   * state to that generation; a failed read binds nothing.
   */
  interface BoundRead {
    readonly outcome: WebAccessReadOutcome
    readonly generation: unknown
  }

  /** ONE Host status read bound to the generation observed when it was issued. */
  const readBound = async (): Promise<BoundRead> => {
    const generation = runner.webAccess.currentGeneration()
    try {
      return { outcome: { kind: 'status', status: await runner.webAccess.getStatus() }, generation }
    } catch (error) {
      return { outcome: { kind: 'unavailable', message: safeErrorMessage(error) }, generation }
    }
  }

  /** Mount ONE menu on a fresh authority token (the previous one is retired). */
  const openMenu = (presentation: WebAccessPresentation): void => {
    const token = ++menuToken
    const previous = menu
    menu = undefined
    previous?.close()
    /**
     * The generation this menu's CURRENT state fact belongs to. It is only
     * stored after an authoritative read settled; setEnabled/getAuthenticatedUrl
     * are then fenced by the port, so an old menu can never write to or fetch a
     * URL from a newly connected Host. A post-action re-read rebinds the menu to
     * the then-current generation.
     */
    let observedGeneration: unknown
    const readStatus = async (): Promise<WebAccessReadOutcome> => {
      const read = await readBound()
      if (read.outcome.kind === 'status') observedGeneration = read.generation
      return read.outcome
    }
    const remoteAccess = runner.remoteAccess
    const request: WebAccessPickerRequest = {
      isCurrent: () => token === menuToken,
      readStatus,
      act: (action) => {
        if (token !== menuToken) return
        dispatch(presentation, action, observedGeneration, readStatus)
      },
      runOwned: (label, task, options) => {
        runOwned(label, task, { ...options, diag: runner.diag, sessionId: () => runner.currentSessionId })
      },
      ...(remoteAccess === undefined ? {} : {
        readRemoteAccessStatus: () => remoteAccess.getStatus(),
      }),
    }
    menu = presentation.open(request)
  }

  /** Re-read the authoritative status and reproject the SAME menu. */
  const refreshMenu = (
    handle: WebAccessMenuHandle,
    readStatus: () => Promise<WebAccessReadOutcome>,
    notice?: WebAccessNotice,
  ): void => {
    runOwned('web status', readStatus, {
      diag: runner.diag,
      sessionId: () => runner.currentSessionId,
      isCancellation: () => handle.isDisposed(),
      onResult: (outcome) => {
        if (handle.isDisposed()) return
        handle.setStatus(outcome, notice)
      },
    })
  }

  /** One settled action: the Host's status plus the visible result line. */
  interface ActionSettlement {
    readonly outcome: WebAccessReadOutcome
    readonly notice?: WebAccessNotice
  }

  /**
   * Run ONE user intent through the Host port. The menu is a LOADING/pending
   * projection while the request runs; the settled status (or the failure
   * notice) is always the Host's own answer, never the requested boolean.
   */
  const dispatch = (
    presentation: WebAccessPresentation,
    action: WebAccessActionId,
    expectedGeneration: unknown,
    readStatus: () => Promise<WebAccessReadOutcome>,
  ): void => {
    const handle = menu
    if (handle === undefined || handle.isDisposed()) return
    handle.setPending(pendingLabel(action))
    const openUrl = deps.openUrl ?? openExternalUrl
    runOwned(`web ${action}`, async (): Promise<ActionSettlement> => {
      let notice: WebAccessNotice | undefined
      switch (action) {
        case 'enable':
          await runner.webAccess.setEnabled(true, expectedGeneration)
          break
        case 'disable':
          await runner.webAccess.setEnabled(false, expectedGeneration)
          break
        case 'open-browser': {
          const { url } = await runner.webAccess.getAuthenticatedUrl(expectedGeneration)
          // Client-local opener only: the Host never runs a browser opener.
          openUrl(url)
          notice = { message: 'Opening browser… (use Copy Link if it does not open)', kind: 'info' }
          break
        }
        case 'copy-link': {
          const { url } = await runner.webAccess.getAuthenticatedUrl(expectedGeneration)
          const copied = await runner.copyToClipboard(url)
          // Only the boolean acknowledgement counts; the URL never becomes a
          // notice/transcript fallback.
          notice = copied
            ? { message: 'Link copied', kind: 'info' }
            : { message: 'Clipboard unavailable', kind: 'error' }
          break
        }
      }
      // The result reaches the user on BOTH surfaces: the base notice line (for
      // a menu the user dismissed) and the open menu's own result row (a menu
      // overlay covers the base surface's notice line at common heights).
      if (notice !== undefined) presentation.notify(notice.message, notice.kind)
      // One authoritative re-read AFTER the action: the menu presents the
      // Host's own settled state instead of the requested one.
      return { outcome: await readStatus(), ...(notice === undefined ? {} : { notice }) }
    }, {
      diag: runner.diag,
      sessionId: () => runner.currentSessionId,
      isCancellation: () => handle.isDisposed(),
      onResult: (settlement) => {
        if (handle.isDisposed()) return
        handle.setStatus(settlement.outcome, settlement.notice)
      },
      onError: (error) => {
        const failure = `web ${action}: ${safeErrorMessage(error)}`
        presentation.notify(failure, 'error')
        // The Host may have settled the request and failed only the read; the
        // ONE authoritative status re-read is what the menu shows either way.
        if (!handle.isDisposed()) refreshMenu(handle, readStatus, { message: failure, kind: 'error' })
      },
    })
  }

  return { registerWeb }
}
