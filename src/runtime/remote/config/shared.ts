/**
 * Shared Remote config wire/contract faces and pure stateless helpers: the
 * official rc.2 wire faces the config adapter consumes plus the helpers shared
 * by the mirror and the config adapters. No state lives here; `RemoteConfigPort`
 * in `config-remote.ts` owns composition and mirror construction.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/config/shared
 */

import type { ProviderCatalogEntry } from '../../../domain/catalog/provider.ts'
import type { RemoteCommandsSource } from '../host-command-remote.ts'
import type { RemoteLlmRemotes } from '../model-remote.ts'
import type { PiTuiAuthorizationNamespace } from '../pi-tui-authorization-contract.ts'
import type { PiTuiCredentialRecordsNamespace } from '../pi-tui-credential-records-contract.ts'
import type { RemotePresetRemotes } from '../preset-remote.ts'
import type { RemoteConnectionGenerationSource } from '../session-reader-remote.ts'
import type { RemoteResultLike } from '../session-writer-remote.ts'
import type { RemoteAccountRemotes } from './account.ts'

/* ------------------------------------------------------------------------- *
 * Structural official rc.2 wire faces (never a Host package import).
 * ------------------------------------------------------------------------- */

/** One path-addressed settings edit, mirroring the official
 *  `SettingsPathOpView` with plain strings (the branded key space never
 *  crosses the port). The path/value payload is opaque wire data. */
export type RemoteSettingsPathOp =
  | { readonly op: 'set'; readonly path: string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: string[] }

/** The official `SettingsNamespaceView` subset the mirror projects. */
export interface RemoteSettingsNamespaceView {
  readonly ns: string
  /** Redacted resolved value (defaults → base → user). */
  readonly value?: unknown
  readonly base?: unknown
  /** Redacted raw USER section; a field's presence marks it user-overridden. */
  readonly user?: unknown
  /** Revision of the raw entry this view was read at (the write fence). */
  readonly revision?: number
}

/** The official `SettingsDescribeValue` subset. */
export interface RemoteSettingsDescribeValue {
  readonly writable?: boolean
  readonly hasDocument?: boolean
  readonly namespaces: readonly RemoteSettingsNamespaceView[]
}

/** The official generated `settings` Remote face consumed by the mirror. */
export interface RemoteSettingsRemotes {
  describe(): Promise<RemoteResultLike<RemoteSettingsDescribeValue>>
  update(ns: string, patch: Record<string, unknown>, expectedRevision: number | undefined): Promise<RemoteResultLike<RemoteSettingsNamespaceView>>
  replace(ns: string, section: Record<string, unknown>, expectedRevision: number | undefined): Promise<RemoteResultLike<RemoteSettingsNamespaceView>>
  mutate(ns: string, ops: readonly RemoteSettingsPathOp[], expectedRevision: number | undefined): Promise<RemoteResultLike<RemoteSettingsNamespaceView>>
}

/** One credential reference view (`dsh-credentials` `CredentialInfo`; the
 *  secret value has no slot). */
export interface RemoteCredentialInfoView {
  readonly configured: boolean
  readonly source?: string
  readonly writable?: boolean
}

/** The official generated `credentials` Remote face (references only). */
export interface RemoteCredentialsRemotes {
  describe(refs: string[]): Promise<RemoteResultLike<Record<string, RemoteCredentialInfoView>>>
  set(ref: string, value: string): Promise<RemoteResultLike<void>>
  unset(ref: string): Promise<RemoteResultLike<void>>
}

/** One selectable permission preset (`PresetOption`). */
export interface RemotePermissionPresetOption {
  readonly value: string
  readonly name: string
  readonly description?: string
}

/** The official `PermissionCatalog` subset the mirror caches. */
export interface RemotePermissionCatalogView {
  readonly options: readonly RemotePermissionPresetOption[]
  readonly defaultPreset?: string
}

/** The official generated `permissionPresets` Remote face. */
export interface RemotePermissionPresetRemotes {
  catalog(): Promise<RemoteResultLike<RemotePermissionCatalogView>>
}

/** The official generated `llm` directory method (`llm/listConfigurableProviders`).
 *  `RemoteLlmRemotes` (model-remote.ts) only declares the discovery probe, so
 *  the directory method is added HERE instead of widening that shared type
 *  (this adapter may not edit it). */
export interface RemoteLlmDirectoryRemotes {
  listConfigurableProviders(): Promise<RemoteResultLike<readonly ProviderCatalogEntry[]>>
}

/** The forwarded Host events this adapter subscribes to (the rc.2
 *  `dsh-api-remotes` allowlist). The scoped subjects arrive as their
 *  projected string identities. */
export interface RemoteConfigEventsSource {
  $on(
    event: 'settings/document-updated',
    listener: (ns: string, revision: number) => void,
  ): () => void
  $on(event: 'credentials/reference-updated', listener: (ref: string) => void): () => void
  $on(event: 'credentials/record-updated', listener: (key: string) => void): () => void
  $on(event: 'permission-presets/catalog-changed', listener: () => void): () => void
  $on(event: 'llm/adapters-updated', listener: () => void): () => void
}

/** The narrow one-source runtime face this adapter consumes. No `sessions`
 *  field is needed: every config read here is process-scoped. The
 *  session-scoped policy read/write belongs to `SessionPolicyPort` (M6-1 F8),
 *  never to this port. */
export interface RemoteConfigRuntimeSource {
  readonly remote: {
    readonly settings: RemoteSettingsRemotes
    readonly credentials: RemoteCredentialsRemotes
    /** The private provider-native authorization namespace mounted by this
     *  package's ONE contribution. Absent until that contribution is mounted. */
    readonly piTuiAuthorization?: PiTuiAuthorizationNamespace
    /** The private stored-credential-RECORD namespace (M6-1 F7B) mounted by
     *  the SAME contribution. Its presence alone is the record capability flag;
     *  a mounted namespace whose Host read fails is a SUPPORTED backend with a
     *  failed read, never a capability gap. */
    readonly piTuiCredentialRecords?: PiTuiCredentialRecordsNamespace
    readonly account?: RemoteAccountRemotes
    readonly commands: RemoteCommandsSource
    readonly permissionPresets: RemotePermissionPresetRemotes
    readonly agentPresets: RemotePresetRemotes
    readonly llm: RemoteLlmRemotes & RemoteLlmDirectoryRemotes
    readonly $on: RemoteConfigEventsSource['$on']
  }
  /** Origin from the authenticated Host identity; never derived from Client input. */
  readonly trustedHostOrigin?: string
  readonly connection: { readonly generation: RemoteConnectionGenerationSource }
}

/** The small local readiness vocabulary (§2.3). */
export type RemoteConfigReadiness = 'ready' | 'stale' | 'unavailable'

/** Whether a value is a plain JSON-shaped record (never an array/class). */
export function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Await one official RemoteResult, folding a carrier throw into the failure
 *  branch (the generated Remote resolves; only an assembly defect throws). */
export async function settledResult<T>(promise: Promise<RemoteResultLike<T>>): Promise<RemoteResultLike<T>> {
  return promise.catch((error: unknown): RemoteResultLike<T> => ({ ok: false, error }))
}

export function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined'
  try {
    return JSON.stringify(value, (_key, entry) => {
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        return Object.fromEntries(Object.keys(entry).sort().map(key => [key, (entry as Record<string, unknown>)[key]]))
      }
      return entry
    }) ?? 'undefined'
  } catch {
    // A non-JSON value (hostile or cyclic) compares by identity only.
    return '\u0000unserializable'
  }
}

export function validRemoteSettingsRevision(revision: unknown): revision is number {
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0
}
