/**
 * The ONE revision- and generation-checked network-preference write mapping
 * of the `Settings → General → Remote access` page.
 *
 * It is the page-facing settlement vocabulary over the Remote ConfigPort's
 * `webStartupPreference.setNetwork` writer: a resolved `accepted` reply is
 * never a save until the authoritative same-generation reread agrees, and a
 * stale revision, a replaced Host or a lost acknowledgement are never painted
 * as success.
 *
 * @module @xmoon76/dsh-pi-tui/tui/panels/remote-access-network-commit
 */

import type {
  RemoteNetworkPreferenceUpdate,
  WebStartupPreferenceConfig,
  WebStartupPreferenceState,
} from '../../runtime/config-port.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type { SettingsWorkspaceCommitOutcome } from './settings-workspace-panel.ts'

/** Whether two four-field network values are the same candidate. */
export function sameRemoteNetworkUpdate(
  a: RemoteNetworkPreferenceUpdate | undefined,
  b: RemoteNetworkPreferenceUpdate | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.bindHost === b.bindHost
    && a.port === b.port
    && a.publicUrl === b.publicUrl
    && a.trustedHosts.length === b.trustedHosts.length
    && a.trustedHosts.every((entry, index) => entry === b.trustedHosts[index])
}

/** Everything the commit mapping needs from the command owner. */
export interface RemoteAccessNetworkCommitInput {
  readonly configReadiness: () => 'ready' | 'stale' | 'unavailable'
  readonly readPreference: () => WebStartupPreferenceState | undefined
  readonly setNetwork: WebStartupPreferenceConfig['setNetwork']
  readonly update: RemoteNetworkPreferenceUpdate
  readonly expectedRevision: number | undefined
  readonly expectedGeneration: object | undefined
}

/**
 * Commit the four network fields atomically under the captured revision and
 * Host authority generation. `verified` is earned only by an accepted write
 * plus a same-authority readback carrying exactly the requested values.
 */
export async function commitRemoteAccessNetwork(
  input: RemoteAccessNetworkCommitInput,
): Promise<SettingsWorkspaceCommitOutcome> {
  if (input.expectedRevision === undefined) {
    return { outcome: 'not-saved', reason: 'the Host setting exposed no revision this choice could be based on' }
  }
  if (input.expectedGeneration === undefined) {
    return { outcome: 'not-saved', reason: 'the Host setting exposed no current authority generation this choice could be based on' }
  }
  if (input.configReadiness() !== 'ready') {
    return { outcome: 'not-saved', reason: `the configuration is ${input.configReadiness()}; the network preference was not changed` }
  }
  if (input.setNetwork === undefined) {
    return { outcome: 'not-saved', reason: 'this Host does not expose the network preference writer (older Host); nothing was changed' }
  }
  const base = input.readPreference()
  if (base === undefined) {
    return { outcome: 'not-saved', reason: 'the Host network preference is unavailable; nothing was changed' }
  }
  if (base.generation === undefined
    || !Object.is(base.generation, input.expectedGeneration)
    || base.revision !== input.expectedRevision) {
    return { outcome: 'not-saved', reason: 'the Host settings authority changed since this edit was read; nothing was changed' }
  }
  let outcome
  try {
    outcome = await input.setNetwork(input.update, input.expectedRevision, input.expectedGeneration)
  } catch (error) {
    return { outcome: 'indeterminate', reason: safeErrorMessage(error) }
  }
  switch (outcome.kind) {
    case 'rejected':
    case 'conflict':
      return { outcome: 'not-saved', reason: outcome.reason }
    case 'outcome-unconfirmed':
      return { outcome: 'indeterminate', reason: outcome.reason }
    case 'accepted':
      break
  }
  if (input.configReadiness() !== 'ready') {
    return { outcome: 'unverified', reason: 'The configuration is not current; the save could not be checked.' }
  }
  const readback = input.readPreference()
  if (readback === undefined || readback.generation === undefined
    || !Object.is(readback.generation, input.expectedGeneration)) {
    return { outcome: 'unverified', reason: 'Could not check the original Host after saving.' }
  }
  if (!sameRemoteNetworkUpdate(readback.network, input.update)) {
    return { outcome: 'unverified', reason: 'The Host read back a different network preference after saving.' }
  }
  return { outcome: 'verified' }
}
