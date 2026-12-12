/** Bind the verified local Profile once to the existing native control plane. */
import type { ProfileDaemonAdminPort } from '../application-runtime.ts'
import type { DaemonControlDeps, DaemonControlProfile } from './local-daemon-control.ts'
import { resolveProfilePackageRoot } from './daemon-launcher.ts'
import { readInstalledDshVersion } from './local-scope.ts'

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

/** The official Host `profileContext` facts the Direct composition reads. */
export interface DirectProfileContextLike {
  readonly name: string
  readonly dir: string
  readonly home: string
  readonly installAnchor: string
}

/**
 * Resolve the Direct-side admin Profile from the SAME official Host
 * `profileContext` the CLI cold-control path consumes, with the SAME
 * installed-package resolution (`daemon-launcher.resolveProfilePackageRoot` +
 * `readInstalledDshVersion`). This proves the local install capability WITHOUT
 * loading the OS managers: it reads the profile manifest and the installed DSH
 * version only, never a Host/manager probe.
 * @param profileContext - the official Host profile facts.
 * @returns the bound Profile facts, or `undefined` when the installed profile
 *   cannot be proven — the caller then offers no install/stop action (fail
 *   closed) instead of falling back to a guessed identity.
 */export function resolveDirectDaemonAdminProfile(
  profileContext: DirectProfileContextLike,
): DaemonControlProfile | undefined {
  // The ONE official package-root rule the CLI cold-control path owns
  // (`daemon-launcher.resolveProfilePackageRoot`); the launcher module is
  // already part of the Direct composition, so this adds no new start graph.
  const packageRoot = resolveProfilePackageRoot(profileContext.dir)
  return {
    name: profileContext.name,
    dir: profileContext.dir,
    home: profileContext.home,
    installAnchor: profileContext.installAnchor,
    packageRoot,
    dshVersion: readInstalledDshVersion(profileContext.installAnchor),
  }
}