import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import SettingsForms from '@deepseek-ai/dsh-settings'
import { loadProfileDirectory, mountRootInclude } from '@deepseek-ai/dsh-app-boot'

/** Real startup row and official settings plane, without launching a TUI or
 * daemon process. The caller owns the Loader and Context lifecycle. */
export async function mountBackendStartupPlane(ctx: Context, root: string, backend: 'direct' | 'daemon') {
  const profileDir = join(root, 'profile')
  const bundleDir = join(root, 'bundle')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const anchor = join(process.cwd(), 'package.json')
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  mkdirSync(bundleDir, { recursive: true })
  const bundle = 'backend-startup-fixture'
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'backend-startup-profile', private: true,
    dsh: { profile: { bundles: [bundle], patch: 'cordis.patch.yml' } },
  }))
  writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
    name: bundle, version: '0.0.0',
    dsh: { bundle: { patch: ['./cordis.patch.yml'] } },
  }))
  const modulePath = join(root, 'startup-row.mjs')
  writeFileSync(modulePath, `export { name, inject, Config, apply } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/startup.ts')).href)}\n`)
  writeFileSync(join(bundleDir, 'cordis.patch.yml'), [
    '- insert:', '    - id: tui-startup', `      name: ${JSON.stringify(modulePath)}`,
    '      config:', `        backend: ${backend}`, '',
  ].join('\n'))
  symlinkSync(bundleDir, join(profileDir, 'node_modules', bundle), 'dir')
  writeFileSync(patchPath, '[]\n')
  ctx.provide('profileContext', {
    name: 'backend-startup-profile', dir: profileDir, patchPath, installAnchor: anchor,
    cwd: root, home: root, startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  } as never)
  // Headless Host fixture: parse a control command, not a public TTY launch.
  // The actual cold-launch provenance is provided by the runner fixture.
  ctx.provide('cmdlineArgs', { get: () => backend === 'direct' ? [] : ['daemon', 'status'] })
  if (ctx.get('appExit') === undefined) ctx.provide('appExit', (code: number) => { throw new Error(`unexpected appExit ${code}`) })
  await ctx.plugin(ConfigEditor)
  await ctx.plugin(SettingsForms)
  const profile = loadProfileDirectory('dsh', profileDir, anchor)
  await mountRootInclude(ctx, patchPath, [...profile.layers.flatMap(layer => layer.patches), ...profile.patches], pathToFileURL(anchor).href, 'dsh')
  await ctx.loader.await()
  return { profileDir, patchPath, anchor }
}
