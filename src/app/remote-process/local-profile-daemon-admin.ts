/** Bind the verified local Profile once to the existing native control plane. */
import type { ProfileDaemonAdminPort } from '../application-runtime.ts'
import type { DaemonControlDeps, DaemonControlProfile } from './local-daemon-control.ts'

export function createProfileDaemonAdmin(
  profile: DaemonControlProfile,
  deps: DaemonControlDeps = {},
): ProfileDaemonAdminPort {
  const bound = Object.freeze({ ...profile })
  const platform = deps.platform ?? process.platform
  return Object.freeze({
    profile: bound.name,
    platform,
    async run(intent: Parameters<ProfileDaemonAdminPort['run']>[0]) {
      const { runDaemonControl } = await import('./local-daemon-control.ts')
      return await runDaemonControl(intent, bound, { ...deps, platform })
    },
  })
}
