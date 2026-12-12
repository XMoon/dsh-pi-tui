import assert from 'node:assert/strict'
import { test } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testLifecycle } from '../../support/temp-lifecycle.ts'

const SMOKE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'tarball-smoke.mjs')
// The repository root IS the package root after the root-package migration:
// scripts/ sits directly under it, so two `..` from the smoke file.
const ROOT = join(SMOKE, '..', '..')

/** Build a minimal tarball with independently observable packed files. */
function leakTarball(life, files) {
  const dir = life.tempDir('smoke-leak-')
  const pkgDir = join(dir, 'package')
  mkdirSync(join(pkgDir, 'dist'), { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: '@xmoon76/dsh-pi-tui',
    version: '0.0.0-test',
    private: false,
  }))
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(pkgDir, 'dist', name + '.mjs'), content + '\nexport const x = 1\n')
  }
  writeFileSync(join(pkgDir, 'README.md'), 'readme\n')
  writeFileSync(join(pkgDir, 'README.en.md'), 'readme\n')
  const tarball = join(dir, 'leak.tgz')
  const tar = spawnSync('tar', ['-czf', tarball, '-C', dir, 'package'], { encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } })
  assert.equal(tar.status, 0, tar.stderr)
  return { dir, tarball }
}

function runSmoke(tarball) {
  const env = { ...process.env, TARBALL_SMOKE_SKIP_INSTALL: '1' }
  // These tests exercise the standalone offline smoke path. Do not let a
  // caller's source-mode shell redirect the child into DSH distribution
  // validation before the tarball leak checks run.
  delete env.DSH_SOURCE_DISTRIBUTION
  return spawnSync(process.execPath, [SMOKE, tarball], {
    env,
    encoding: 'utf8',
  })
}

test('offline tarball smoke reports every distinct packaged absolute-path leak', t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const files = {
    checkout: '// ' + realpathSync(ROOT),
    home: '// /home/someone/else/file',
    mac: '// /Users/someone/private/file',
    ci: '// /home/runner/work/dsh-pi-tui/dsh-pi-tui/dist/index.mjs',
    brewBin: "// '/home/linuxbrew/.linuxbrew/bin/private/source.ts'",
    brewSbin: "// '/home/linuxbrew/.linuxbrew/sbin/private/source.ts'",
    brewLib: "// '/home/linuxbrew/.linuxbrew/lib/private.ts'",
    brewHome: "// '/home/linuxbrew/private/file'",
    windowsShort: '// C:\\repo\\README.md',
    windowsHome: '// C:\\Users\\dev\\project\\dist\\index.mjs',
  }
  const { tarball } = leakTarball(life, files)
  const result = runSmoke(tarball)
  assert.ifError(result.error)
  assert.notEqual(result.status, 0, result.stdout)
  const report = result.stdout.split('\n').find(line => line.startsWith('FAIL no workspace absolute paths in packaged files'))
  assert.ok(report, result.stdout)
  for (const name of Object.keys(files)) assert.ok(report.includes(name + '.mjs'), report)
})

test('offline tarball smoke permits the fixed Linuxbrew directories and escaped regex slashes', t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { tarball } = leakTarball(life, {
    index: "// ['/home/linuxbrew/.linuxbrew/bin', '/home/linuxbrew/.linuxbrew/sbin']",
    regex: String.raw`const marker = /(\\x1b_pi:c\\x07)\\x1b_pi:fc\\x07(.*?)(?:\\x1b_pi:\\/fc\\x07|$)/s;`,
  })
  const result = runSmoke(tarball)
  assert.ifError(result.error)
  assert.match(result.stdout, /ok\s+no workspace absolute paths in packaged files/)
})
