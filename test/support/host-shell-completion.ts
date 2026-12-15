import type { HostShellCompletionPort } from '../../src/runtime/host-shell-completion-port.ts'

/** Narrow empty Host completion capability for tests that only exercise routing/fences. */
export const EMPTY_HOST_SHELL_COMPLETION: HostShellCompletionPort = {
  pathLiteralDialect: 'bash',
  async complete() {
    return { kind: 'ok', candidates: [] }
  },
}
