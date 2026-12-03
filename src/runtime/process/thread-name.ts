import fs from 'node:fs'
import { createRequire } from 'node:module'
import { resolveDshKoffi } from '../native-process/installed-dsh.ts'
import type { Diag } from './diagnostics.ts'

/** Name the current entry thread without rewriting the OS command line.
 * Naming is diagnostic, not a startup admission condition. */
export function nameMainThread(
  name: 'xmdsh-host' | 'xmdsh-client',
  dshAnchor: string,
  diag: Pick<Diag, 'warn'>,
): void {
  const platform = process.platform
  if (platform === 'linux') {
    try {
      fs.writeFileSync('/proc/thread-self/comm', name)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (typeof code !== 'string') throw error
      diag.warn(`Linux thread naming unavailable (${code})`, { code })
    }
    return
  }
  if (platform !== 'darwin' && platform !== 'win32') return

  // Bind only the optional naming symbols. A missing symbol must not poison
  // the mandatory process-identity bridge. These calls must be synchronous:
  // both APIs name the calling OS thread, not an FFI worker.
  let status: number
  try {
    const koffi = createRequire(import.meta.url)(resolveDshKoffi(dshAnchor)) as typeof import('koffi')
    if (platform === 'darwin') {
      const libsystem = koffi.load('/usr/lib/libSystem.B.dylib')
      const setName = libsystem.func('pthread_setname_np', 'int', ['const char *'])
      status = setName(name)
    } else {
      const kernel32 = koffi.load('kernel32.dll')
      const currentThread = kernel32.func('__stdcall', 'GetCurrentThread', 'void *', [])
      const setDescription = kernel32.func('__stdcall', 'SetThreadDescription', 'int32', ['void *', 'const char16_t *'])
      // GetCurrentThread returns a pseudo-handle, not an owned handle.
      status = setDescription(currentThread(), name)
    }
  } catch {
    diag.warn('Native thread naming unavailable', { code: 'NATIVE_UNAVAILABLE' })
    return
  }
  // pthread returns an error number; HRESULT is a signed 32-bit value.
  if (platform === 'darwin' ? status !== 0 : status < 0) {
    diag.warn('Native thread naming failed', { code: 'NATIVE_CALL_FAILED', status })
  }
}
