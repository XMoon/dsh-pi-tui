/**
 * The truthful-unavailable {@link SessionAutoResumePort} default for
 * `TuiCommandRunner` fakes. A suite that exercises `/auto-resume` supplies
 * its own explicit port.
 *
 * @module test/support/session-auto-resume-fake
 */

import type {
  SessionAutoResumePort,
  SessionAutoResumeSnapshot,
} from '../../src/runtime/session-auto-resume-port.ts'

export function unavailableSessionAutoResumePort(): SessionAutoResumePort {
  const snapshot: SessionAutoResumeSnapshot = { availability: 'unavailable' }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    refresh: async () => snapshot,
    decide: async () => false,
    dispose: () => {},
  }
}
