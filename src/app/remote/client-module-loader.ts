/**
 * Shared zero-21-remote module-loading primitives for the full Client runtime
 * and the lightweight companion Client runtime.
 *
 * rc.2+ publishes the official `/client` plugin entries as browser-form
 * `window.__ModuleLoader__.load(...)` bundles (or standalone Node ESM variants
 * selected by condition). This module owns the scoped loader shim, the exact
 * platform static module table, generated `/remote` contribution validation,
 * and a process-wide `(realpath(resolved bundle file), bundleId)` single-flight
 * capture cache so evaluating a browser-form bundle once per process can never
 * capture an empty namespace on a later load, even through a different caller
 * anchor. Captures are serialized because the temporary
 * `window.__ModuleLoader__` shim is process-global across `await import(...)`.
 *
 * @module app/remote/client-module-loader
 */

import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import * as clientStore from '@deepseek-ai/dsh-client-store'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'

type ModuleFactory = (requireModule: (specifier: string) => unknown) => unknown
type ModuleLoader = (registration: { id: string; factory: ModuleFactory }) => void

/** The official web shell's platform static modules, which the browser-form
 * `/client` bundles resolve through the Loader's `require` (the published web
 * seed shares exactly these singletons). The Node Client shell is that shell:
 * it supplies the installed Harness-family `@deepseek-ai/dsh-client-store`
 * instance instead of relying on a transitive resolution from a bundle's own
 * package graph. `@deepseek-ai/cordis` is imported directly by the runtime
 * modules and therefore already resolves normally.
 * Exported only as a module-internal seam (never a package export) so the L5
 * contract test can prove every factory sees the same namespace. */
export const CLIENT_PLATFORM_MODULES: Readonly<Record<string, unknown>> = {
  '@deepseek-ai/dsh-client-store': clientStore,
}

/** The loader's bare-dependency resolver: platform statics first, then the
 *  CALLER's installation resolver. The real Client passes the DSH anchor
 *  resolver so every non-platform dependency of a browser-form bundle also
 *  resolves from the anchored installation, never from an unrelated source
 *  tree. */
export function createPlatformRequire(fallback: (specifier: string) => unknown): (specifier: string) => unknown {
  return specifier => Object.hasOwn(CLIENT_PLATFORM_MODULES, specifier)
    ? CLIENT_PLATFORM_MODULES[specifier]
    : fallback(specifier)
}

/**
 * The exact scoped loader admission rules (module-internal seam, exercised by
 * the L5 loader-exactness test): reject an unknown registration id, a
 * duplicate id, a non-function factory, and a `/client` dependency requested
 * before its dependency-order capture; admit a directly imported Node bundle
 * for an id the loader did not register; report missing expected ids.
 */
export function createScopedClientModuleLoader(
  expectedIds: readonly string[],
  /**
   * The bare-specifier resolver a captured bundle uses for its non-`/client`
   * dependencies. Defaults to this module's own installation; an installed
   * Client process passes the resolver anchored at its real DSH installation
   * so no source-tree copy can participate.
   */
  requireFrom: (specifier: string) => unknown = createRequire(import.meta.url),
): {
  load: ModuleLoader
  requireModule: (specifier: string) => unknown
  registeredIds(): readonly string[]
  acceptImported(id: string, module: unknown): void
  assertComplete(): void
} {
  const nodeRequire = requireFrom
  const registrations = new Map<string, ModuleFactory>()
  const captured = new Map<string, unknown>()

  const requireModule = (specifier: string): unknown => {
    if (specifier.endsWith('/client')) {
      const id = specifier.slice(0, -'/client'.length)
      const module = captured.get(id)
      if (module === undefined) {
        throw new Error(`official Client module ${specifier} was requested before ${id} was captured`)
      }
      return module
    }
    return nodeRequire(specifier)
  }

  const load: ModuleLoader = ({ id, factory }) => {
    if (!expectedIds.includes(id)) {
      throw new Error(`official Client bundle loader received an unexpected registration id: ${String(id)}`)
    }
    if (registrations.has(id)) {
      throw new Error(`official Client bundle ${id} registered twice`)
    }
    if (typeof factory !== 'function') {
      throw new Error(`official Client bundle ${id} registered a non-function factory`)
    }
    registrations.set(id, factory)
    captured.set(id, factory(requireModule))
  }

  /**
   * Admit one directly imported bundle whose `./client` entry did not register
   * through the loader shim (the standalone Node variant). The module joins the
   * SAME table {@link requireModule} resolves `/client` dependencies from, so a
   * registering bundle can still depend on a Node-variant one. A bundle that did
   * register is left to its own registration: the browser factory result is the
   * authoritative module for that id.
   * @param id - the bundle's registration id.
   * @param module - the imported module namespace.
   * @throws when the id is unexpected or already admitted by a direct import.
   */
  const acceptImported = (id: string, module: unknown): void => {
    if (!expectedIds.includes(id)) {
      throw new Error(`official Client bundle import produced an unexpected id: ${String(id)}`)
    }
    if (registrations.has(id)) return
    if (captured.has(id)) {
      throw new Error(`official Client bundle ${id} was imported as a Node module twice`)
    }
    captured.set(id, module)
  }

  return {
    load,
    requireModule,
    registeredIds: () => [...registrations.keys()],
    acceptImported,
    assertComplete(): void {
      for (const id of expectedIds) {
        if (!captured.has(id)) {
          throw new Error(`official Client bundle ${id} was neither registered through __ModuleLoader__ nor imported as a Node module`)
        }
      }
    },
  }
}

/**
 * Install the temporary `window.__ModuleLoader__` shim around exactly the
 * bundle imports, preserving the exact previous process state: when
 * `globalThis.window` is absent, only the minimal temporary object is created
 * and deleted again; when a `window` own property already exists (including a
 * property whose value is `undefined`/`null`, and accessor descriptors), its
 * exact property descriptor is restored, and any pre-existing
 * `__ModuleLoader__` property descriptor on an existing window object is
 * preserved and restored verbatim.
 * @returns the restore function; it must run before any Client plugin executes
 * (and on every failure path).
 */
export function installScopedModuleLoaderShim(load: ModuleLoader): () => void {
  const globalScope = globalThis as Record<string, unknown>
  const previousWindowDescriptor = Object.getOwnPropertyDescriptor(globalScope, 'window')
  const previousWindowValue = previousWindowDescriptor?.value
  const usableExistingWindow = (typeof previousWindowValue === 'object' && previousWindowValue !== null)
    || typeof previousWindowValue === 'function'
  let previousLoaderDescriptor: PropertyDescriptor | undefined

  const install = (): void => {
    if (usableExistingWindow) {
      const existingWindow = previousWindowValue as Record<string, unknown>
      previousLoaderDescriptor = Object.getOwnPropertyDescriptor(existingWindow, '__ModuleLoader__')
      existingWindow.__ModuleLoader__ = { load }
    } else {
      Object.defineProperty(globalScope, 'window', {
        configurable: true,
        writable: true,
        value: { __ModuleLoader__: { load } },
      })
    }
  }
  const restore = (): void => {
    if (previousWindowDescriptor === undefined) {
      delete globalScope.window
      return
    }
    Object.defineProperty(globalScope, 'window', previousWindowDescriptor)
    if (usableExistingWindow) {
      const existingWindow = previousWindowValue as Record<string, unknown>
      if (previousLoaderDescriptor === undefined) {
        delete existingWindow.__ModuleLoader__
      } else {
        Object.defineProperty(existingWindow, '__ModuleLoader__', previousLoaderDescriptor)
      }
    }
  }

  install()
  return restore
}

/** Validate one generated Remote contribution module namespace. */
export function requireRemoteContribution(specifier: string, contribution: unknown): TypertRemoteContribution {
  if (
    typeof contribution !== 'object'
    || contribution === null
    || !Array.isArray((contribution as { readonly descriptors?: unknown }).descriptors)
  ) {
    throw new Error(`remote client domains: installed ${specifier} is not a generated Remote contribution`)
  }
  return contribution as TypertRemoteContribution
}

export interface ScopedClientBundleCaptureOptions {
  readonly anchor: string
  readonly bundleId: string
  readonly specifier: string
  readonly expectedIds: readonly string[]
  readonly accepted?: readonly { readonly id: string; readonly module: unknown }[]
  readonly requireFromAnchor: NodeJS.Require
}

/** Process-wide single-flight captures keyed by
 * `(realpath(resolved module file), bundleId)`. A rejection stays cached: ESM
 * evaluates each bundle at most once per process, so a retry cannot re-run the
 * registration and must fail fast. */
const scopedClientBundleCaptures = new Map<string, Promise<unknown>>()
let scopedClientBundleCaptureQueue: Promise<void> = Promise.resolve()

function enqueueScopedClientBundleCapture<T>(capture: () => Promise<T>): Promise<T> {
  const pending = scopedClientBundleCaptureQueue.then(capture, capture)
  scopedClientBundleCaptureQueue = pending.then(() => undefined, () => undefined)
  return pending
}

/**
 * Capture one `/client` bundle's authoritative plugin module exports through a
 * fresh scoped loader shim, admitting already-captured Node-variant
 * dependencies first. The result is cached by
 * `(realpath(resolved module file), bundleId)`, so a later load (in either the
 * full Client runtime or the companion Client runtime, even through another
 * anchor that resolves the same physical module) reuses the original
 * browser-factory exports instead of capturing the empty ESM namespace of an
 * already-evaluated browser bundle.
 */
export function captureScopedClientBundleOnce(
  options: ScopedClientBundleCaptureOptions,
): Promise<unknown> {
  const resolved = realpathSync(options.requireFromAnchor.resolve(options.specifier))
  const key = `${resolved}\u0000${options.bundleId}`
  let pending = scopedClientBundleCaptures.get(key)
  if (pending === undefined) {
    pending = enqueueScopedClientBundleCapture(() => captureScopedClientBundle(options, resolved))
    scopedClientBundleCaptures.set(key, pending)
  }
  return pending
}

async function captureScopedClientBundle(
  options: ScopedClientBundleCaptureOptions,
  resolved: string,
): Promise<unknown> {
  const loader = createScopedClientModuleLoader(
    options.expectedIds,
    createPlatformRequire(options.requireFromAnchor),
  )
  for (const dependency of options.accepted ?? []) {
    loader.acceptImported(dependency.id, dependency.module)
  }
  const restoreShim = installScopedModuleLoaderShim(loader.load)
  try {
    const imported = await import(pathToFileURL(resolved).href)
    const registered = loader.registeredIds().includes(options.bundleId)
    if (!registered && (typeof imported !== 'object' || imported === null || Object.keys(imported).length === 0)) {
      throw new Error(`official Client bundle ${options.bundleId} did not register or export a Node module`)
    }
    loader.acceptImported(options.bundleId, imported)
    const module = loader.requireModule(`${options.bundleId}/client`)
    if (typeof module !== 'object' || module === null) {
      throw new Error(`official Client bundle ${options.bundleId} did not capture a plugin module`)
    }
    return module
  } finally {
    restoreShim()
  }
}
