/**
 * The Darwin bridge's ONLY Koffi source: the installed DSH installation.
 *
 * These tests prove the anchor contract without an ambient module path:
 * a fixture DSH installation owns `dsh-subprocess-local`, which owns Koffi;
 * a non-DSH anchor fails closed even when the repository's own node_modules
 * could satisfy `@deepseek-ai/dsh-subprocess-local`; and a child process with
 * a polluted NODE_PATH still reads through the fixture Koffi. The fixture
 * Koffi wrapper records its own load so a resolver that silently loaded the
 * repository's Koffi cannot pass.
 *
 * @module @xmoon76/dsh-pi-tui/native-process-koffi.test
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test, vi, type TestContext } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { copyKoffiPackage } from '../support/darwin-koffi-fixture.ts'
import { resolveDshKoffi } from '../../src/runtime/native-process/darwin.ts'
import { nameMainThread } from '../../src/runtime/process/thread-name.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const KOFFI_VERSION = JSON.parse(readFileSync(join(dirname(createRequire(import.meta.url).resolve('koffi')), 'package.json'), 'utf8')).version as string
const DARWIN_ONLY = process.platform !== 'darwin' ? 'Darwin kernel process identity requires macOS' : false

interface Fixture {
  readonly root: string
  readonly anchor: string
  readonly marker?: string
}

function writeManifest(directory: string, manifest: Record<string, unknown>): void {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

function writeKoffiOwner(directory: string, declaredVersion = KOFFI_VERSION): void {
  writeManifest(directory, {
    name: '@deepseek-ai/dsh-subprocess-local',
    version: '0.2.2-rc.5',
    dependencies: { koffi: declaredVersion },
  })
}

function writeDsh(directory: string): void {
  writeManifest(directory, { name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' })
}

/** Replace the fixture Koffi with a load-recording wrapper around the real
 * pinned package. A wrong implementation that loads the repository's Koffi
 * directly can therefore never produce the marker. */
function wrapFixtureKoffi(nodeModules: string, marker: string): void {
  const real = join(nodeModules, 'koffi-real')
  renameSync(join(nodeModules, 'koffi'), real)
  writeManifest(join(nodeModules, 'koffi'), { name: 'koffi', version: KOFFI_VERSION, main: 'index.cjs' })
  writeFileSync(join(nodeModules, 'koffi', 'index.cjs'), [
    "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'fixture-koffi-loaded\\n')",
    'module.exports = require(' + JSON.stringify(join(real, 'index.cjs')) + ')',
    '',
  ].join('\n'))
}

function fixture(t: TestContext, options: { subprocess?: boolean; koffi?: boolean; wrapped?: boolean; declaredVersion?: string } = {}): Fixture {
  const { subprocess = true, koffi = true, wrapped = false, declaredVersion = KOFFI_VERSION } = options
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-koffi-test-')
  const nodeModules = join(root, 'node_modules')
  const dshDir = join(nodeModules, '@deepseek-ai', 'dsh')
  writeDsh(dshDir)
  if (subprocess) {
    writeKoffiOwner(join(nodeModules, '@deepseek-ai', 'dsh-subprocess-local'), declaredVersion)
    if (koffi) {
      copyKoffiPackage(nodeModules)
    } else {
      writeManifest(join(nodeModules, 'koffi'), { name: 'koffi', version: '0.0.0', exports: {} })
    }
  } else {
    // Shadow any workspace-ancestor copy: this fixture's own node_modules must
    // decide resolution without climbing into the repository's dependencies.
    writeManifest(join(nodeModules, '@deepseek-ai', 'dsh-subprocess-local'), {
      name: '@deepseek-ai/dsh-subprocess-local',
      version: '0.0.0',
      exports: {},
    })
  }
  let marker: string | undefined
  if (wrapped) {
    marker = join(root, 'koffi-loaded.txt')
    wrapFixtureKoffi(nodeModules, marker)
  }
  return { root, anchor: join(dshDir, 'package.json'), ...(marker === undefined ? {} : { marker }) }
}

/** A DSH package nested below another module root, with its dependency either
 * in the SAME nested node_modules or in a polluted outer node_modules. */
function nestedFixture(t: TestContext, { pollutedAncestor = false } = {}): Fixture {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-koffi-nested-')
  const outerModules = join(root, 'node_modules')
  const nestedModules = join(outerModules, 'outer', 'node_modules')
  const dshDir = join(nestedModules, '@deepseek-ai', 'dsh')
  writeDsh(dshDir)
  if (pollutedAncestor) {
    writeKoffiOwner(join(outerModules, '@deepseek-ai', 'dsh-subprocess-local'))
    copyKoffiPackage(outerModules)
  } else {
    writeKoffiOwner(join(nestedModules, '@deepseek-ai', 'dsh-subprocess-local'))
    copyKoffiPackage(nestedModules)
  }
  return { root, anchor: join(dshDir, 'package.json') }
}

/** A pnpm-style virtual store: packages sit in separate `<name>@<version>`
 * directories under one `.mise` store, with a shared hoisted `node_modules`. */
function pnpmFixture(t: TestContext): Fixture {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-koffi-pnpm-')
  const store = join(root, 'node_modules', '.mise')
  const dshDir = join(store, '@deepseek-ai+dsh@0.2.2-rc.5_a', 'node_modules', '@deepseek-ai', 'dsh')
  const subprocessDir = join(store, '@deepseek-ai+dsh-subprocess-local@0.2.2-rc.5_a', 'node_modules', '@deepseek-ai', 'dsh-subprocess-local')
  writeDsh(dshDir)
  writeKoffiOwner(subprocessDir)
  const hoistedModules = join(store, 'node_modules')
  copyKoffiPackage(hoistedModules)
  mkdirSync(join(hoistedModules, '@deepseek-ai'), { recursive: true })
  symlinkSync(subprocessDir, join(hoistedModules, '@deepseek-ai', 'dsh-subprocess-local'), 'dir')
  return { root, anchor: join(dshDir, 'package.json') }
}

function koffiPackageName(entry: string): string {
  return JSON.parse(readFileSync(join(dirname(entry), 'package.json'), 'utf8')).name as string
}

function runNativeRead(env: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } {
  const identity = pathToFileURL(join(ROOT, 'src', 'runtime', 'native-process', 'identity.ts')).href
  const script = `import { readKernelProcess } from ${JSON.stringify(identity)}; process.stdout.write(JSON.stringify(readKernelProcess(process.pid)))`
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, ...env },
  })
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
}

test('Koffi resolves from the DSH subprocess-local dependency', t => {
  const value = fixture(t)
  const entry = resolveDshKoffi(value.anchor)
  assert.equal(koffiPackageName(entry), 'koffi')
  assert.equal(entry, realpathSync(join(value.root, 'node_modules', 'koffi', 'index.cjs')))
})

test('the owner version string is not a runtime Koffi version gate', t => {
  const value = fixture(t, { declaredVersion: '^999.0.0' })
  assert.equal(koffiPackageName(resolveDshKoffi(value.anchor)), 'koffi')
})

test('a changed owner Koffi version string does not block the real bridge', { timeout: 60_000 }, t => {
  const reason = DARWIN_ONLY
  if (reason) t.skip(reason)
  const value = fixture(t, { wrapped: true, declaredVersion: '^999.0.0' })
  const read = runNativeRead({ SPLIT_PROCESS_DSH_ANCHOR: value.anchor, NODE_PATH: '' })
  assert.equal(read.status, 0, read.stderr)
  assert.equal(JSON.parse(read.stdout).kind, 'alive')
  assert.ok(value.marker !== undefined && existsSync(value.marker), 'the fixture wrapper must have loaded')
})

test('a non-DSH anchor cannot borrow Koffi from an ancestor node_modules', t => {
  // The TUI's own manifest is NOT a DSH installation, but this checkout does
  // have `@deepseek-ai/dsh-subprocess-local` in its devDependency tree. The
  // name check must reject the anchor before createRequire can walk there.
  assert.throws(() => resolveDshKoffi(join(ROOT, 'package.json')), /DSH anchor/u)
  const value = fixture(t)
  assert.throws(() => resolveDshKoffi(join(value.root, 'package.json')), /DSH anchor/u)
})

test('a DSH installation without the subprocess-local owner or Koffi fails closed', t => {
  const withoutSubprocess = fixture(t, { subprocess: false })
  assert.throws(() => resolveDshKoffi(withoutSubprocess.anchor))
  const withoutKoffi = fixture(t, { koffi: false })
  assert.throws(() => resolveDshKoffi(withoutKoffi.anchor))
})

test('a nested DSH installation resolves Koffi through Node resolution without a handwritten closure', t => {
  const nested = nestedFixture(t)
  assert.equal(koffiPackageName(resolveDshKoffi(nested.anchor)), 'koffi')
  const polluted = nestedFixture(t, { pollutedAncestor: true })
  assert.equal(koffiPackageName(resolveDshKoffi(polluted.anchor)), 'koffi',
    'an ancestor node_modules selected by Node resolution is not rejected by a fake closure rule')
})

test('Koffi resolution trusts package identity over a textual dependency declaration', t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-koffi-no-declaration-')
  const nodeModules = join(root, 'node_modules')
  const dshDir = join(nodeModules, '@deepseek-ai', 'dsh')
  const subprocessDir = join(nodeModules, '@deepseek-ai', 'dsh-subprocess-local')
  writeDsh(dshDir)
  writeManifest(subprocessDir, { name: '@deepseek-ai/dsh-subprocess-local', version: '0.2.2-rc.5' })
  copyKoffiPackage(nodeModules)
  const entry = resolveDshKoffi(join(dshDir, 'package.json'))
  assert.equal(koffiPackageName(entry), 'koffi')
})

test('a pnpm virtual-store DSH closure resolves through its .mise store', t => {
  const value = pnpmFixture(t)
  const entry = resolveDshKoffi(value.anchor)
  assert.equal(koffiPackageName(entry), 'koffi')
  assert.ok(realpathSync(entry).includes(`${join('node_modules', '.mise')}`))
})

test('the real Darwin bridge reads through the fixture anchor, never a polluted NODE_PATH', { timeout: 60_000 }, t => {
  const reason = DARWIN_ONLY
  if (reason) t.skip(reason)
  const value = fixture(t, { wrapped: true })
  const cleanMarker = value.marker
  assert.ok(cleanMarker !== undefined, 'the wrapped fixture must expose its load marker')
  if (cleanMarker === undefined) return
  assert.equal(existsSync(cleanMarker), false, 'the marker must not exist before the first load')
  const clean = runNativeRead({ SPLIT_PROCESS_DSH_ANCHOR: value.anchor, NODE_PATH: '' })
  assert.equal(clean.status, 0, clean.stderr)
  assert.equal(JSON.parse(clean.stdout).kind, 'alive')
  assert.ok(existsSync(cleanMarker), 'the fixture Koffi wrapper must be the module that actually loaded')

  const badAnchor = runNativeRead({ SPLIT_PROCESS_DSH_ANCHOR: join(ROOT, 'package.json'), NODE_PATH: '' })
  assert.equal(badAnchor.status, 0, badAnchor.stderr)
  assert.deepEqual(JSON.parse(badAnchor.stdout), { kind: 'unknown', code: 'NATIVE_UNAVAILABLE' })

  const polluted = join(value.root, 'polluted')
  mkdirSync(join(polluted, 'node_modules', 'koffi'), { recursive: true })
  writeFileSync(join(polluted, 'node_modules', 'koffi', 'package.json'), `${JSON.stringify({
    name: 'koffi',
    version: '3.3.8',
    main: 'index.cjs',
  })}\n`)
  writeFileSync(join(polluted, 'node_modules', 'koffi', 'index.cjs'), "throw new Error('ambient koffi must not be loaded')\n")
  rmSync(cleanMarker, { force: true })
  const withPollution = runNativeRead({
    SPLIT_PROCESS_DSH_ANCHOR: value.anchor,
    NODE_PATH: join(polluted, 'node_modules'),
  })
  assert.equal(withPollution.status, 0, withPollution.stderr)
  assert.equal(JSON.parse(withPollution.stdout).kind, 'alive')
  assert.ok(existsSync(cleanMarker), 'the fixture Koffi wrapper must still be the loaded module under pollution')
})

test('explicit Darwin installation anchors reject unavailable Koffi and recover within the same process', { timeout: 60_000 }, t => {
  const reason = DARWIN_ONLY
  if (reason) t.skip(reason)
  const available = fixture(t, { wrapped: true })
  const unavailable = fixture(t, { koffi: false })
  const identity = pathToFileURL(join(ROOT, 'src', 'runtime', 'native-process', 'identity.ts')).href
  const script = `
    import assert from 'node:assert/strict'
    import { existsSync } from 'node:fs'
    import { readKernelProcess } from ${JSON.stringify(identity)}
    delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    assert.deepEqual(readKernelProcess(process.pid), { kind: 'unknown', code: 'NATIVE_UNAVAILABLE' })
    process.env.SPLIT_PROCESS_DSH_ANCHOR = ${JSON.stringify(available.anchor)}
    const ambient = readKernelProcess(process.pid)
    assert.equal(ambient.kind, 'alive', 'the ambient installation must read the live process')
    assert.ok(existsSync(${JSON.stringify(available.marker)}), 'the ambient installation must load its own Koffi')
    assert.deepEqual(readKernelProcess(process.pid, ${JSON.stringify(unavailable.anchor)}),
      { kind: 'unknown', code: 'NATIVE_UNAVAILABLE' }, 'the explicit installation cannot borrow the ambient Koffi')
    assert.equal(readKernelProcess(process.pid, ${JSON.stringify(available.anchor)}).kind,
      'alive', 'the available explicit installation must not inherit the previous failure')
    process.env.SPLIT_PROCESS_DSH_ANCHOR = ${JSON.stringify(unavailable.anchor)}
    assert.deepEqual(readKernelProcess(process.pid), { kind: 'unknown', code: 'NATIVE_UNAVAILABLE' },
      'an ambient installation change must not reuse the previous bridge')
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, SPLIT_PROCESS_DSH_ANCHOR: available.anchor, NODE_PATH: '' },
  })
  assert.equal(result.status, 0, result.stderr)
})

test('a Direct launcher entry wins over an inherited Split anchor', { timeout: 60_000 }, t => {
  const reason = DARWIN_ONLY
  if (reason) t.skip(reason)
  const inherited = fixture(t, { wrapped: true })
  const direct = fixture(t, { wrapped: true })
  const entry = join(direct.root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  mkdirSync(dirname(entry), { recursive: true })
  const scopeModule = pathToFileURL(join(ROOT, 'src', 'app', 'remote-process', 'local-scope.ts')).href
  writeFileSync(entry, `import { readProcessStartDiagnostic } from ${JSON.stringify(scopeModule)}; process.stdout.write(JSON.stringify({ value: readProcessStartDiagnostic() }))\n`)
  const result = spawnSync(process.execPath, [entry], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, SPLIT_PROCESS_DSH_ANCHOR: inherited.anchor, NODE_PATH: '' },
  })
  assert.equal(result.status, 0, result.stderr)
  const observed = JSON.parse(result.stdout) as { value?: string }
  const diagnostic = observed.value
  assert.equal(typeof diagnostic, 'string')
  if (typeof diagnostic !== 'string') return
  assert.match(diagnostic, /^[0-9A-F-]{36}:\d+:\d+\.\d+$/u)
  assert.ok(direct.marker !== undefined && existsSync(direct.marker), 'the Direct installation Koffi must be the loaded module')
  assert.ok(inherited.marker === undefined || !existsSync(inherited.marker), 'the inherited Split anchor Koffi must never load')
})

const NATIVE_NAMING_ONLY = process.platform !== 'darwin' && process.platform !== 'win32'
  ? 'native thread naming requires macOS or Windows' : false

test('names the calling native thread through the installed DSH Koffi owner', { timeout: 60_000 }, t => {
  const reason = NATIVE_NAMING_ONLY
  if (reason) t.skip(reason)
  const value = fixture(t, { wrapped: true })
  const naming = pathToFileURL(join(ROOT, 'src', 'runtime', 'process', 'thread-name.ts')).href
  const resolver = pathToFileURL(join(ROOT, 'src', 'runtime', 'native-process', 'installed-dsh.ts')).href
  const script = `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    import { createRequire } from 'node:module';
    import { nameMainThread } from ${JSON.stringify(naming)};
    import { resolveDshKoffi } from ${JSON.stringify(resolver)};
    const anchor = ${JSON.stringify(value.anchor)};
    const warnings = [];
    const diag = { warn: (message, fields) => warnings.push({ message, fields }) };
    const argv = [...process.argv];
    nameMainThread('xmdsh-host', anchor, diag);
    assert.deepEqual(warnings, []);
    // Check the actual owner before the independent reader loads its binding.
    assert.ok(existsSync(${JSON.stringify(value.marker)}));
    const koffi = createRequire(anchor)(resolveDshKoffi(anchor));
    function readName() {
      if (process.platform === 'darwin') {
        const lib = koffi.load('/usr/lib/libSystem.B.dylib');
        const self = lib.func('pthread_self', 'void *', []);
        const getName = lib.func('pthread_getname_np', 'int', ['void *', 'void *', 'size_t']);
        const buffer = Buffer.alloc(64);
        assert.equal(getName(self(), buffer, buffer.length), 0);
        return buffer.toString('utf8').split('\\0', 1)[0];
      }
      const lib = koffi.load('kernel32.dll');
      const currentThread = lib.func('__stdcall', 'GetCurrentThread', 'void *', []);
      const getDescription = lib.func('__stdcall', 'GetThreadDescription', 'int32', ['void *', 'void *']);
      const localFree = lib.func('__stdcall', 'LocalFree', 'void *', ['void *']);
      const output = Buffer.alloc(koffi.sizeof('void *'));
      assert.ok(getDescription(currentThread(), output) >= 0);
      const pointer = koffi.decode(output, 'void *');
      assert.ok(pointer);
      try {
        return koffi.decode(pointer, 'const char16_t *');
      } finally {
        assert.equal(localFree(pointer), null);
      }
    }
    assert.equal(readName(), 'xmdsh-host');
    nameMainThread('xmdsh-client', anchor, diag);
    assert.deepEqual(warnings, []);
    assert.equal(readName(), 'xmdsh-client');
    assert.deepEqual(process.argv, argv);
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, NODE_PATH: '' },
  })
  assert.equal(result.status, 0, result.stderr)
})

test('missing native naming dependency reports unavailability without throwing', t => {
  const reason = NATIVE_NAMING_ONLY
  if (reason) t.skip(reason)
  const value = fixture(t, { koffi: false })
  const warnings: unknown[] = []
  assert.doesNotThrow(() => nameMainThread('xmdsh-host', value.anchor, {
    warn: (_message, fields) => { warnings.push(fields?.code) },
  }))
  assert.deepEqual(warnings, ['NATIVE_UNAVAILABLE'])
})

test('a read-only procfs leaves thread naming nonfatal and reports the OS error', t => {
  if (process.platform !== 'linux') t.skip('read-only procfs thread naming requires Linux')
  const warnings: unknown[] = []
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
    throw Object.assign(new Error('read-only file system'), { code: 'EROFS' })
  })
  try {
    assert.doesNotThrow(() => nameMainThread('xmdsh-host', '', {
      warn: (_message, fields) => { warnings.push(fields?.code) },
    }))
    assert.deepEqual(warnings, ['EROFS'])
  } finally {
    write.mockRestore()
  }
})
