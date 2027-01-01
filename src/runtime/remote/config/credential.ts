/**
 * Credential references and stored-record lifecycle: `RemoteCredentialConfig`
 * implements the credential port over the generated credentials face, the
 * private `piTuiCredentialRecords` namespace, the bound event seat, and the
 * accepted-write lifetime. `RECORD_DELETE_UNCONFIRMED_CODE` and
 * `RecordDeleteUnconfirmedError` are its unconfirmed-delete contract.
 * `RemoteConfigPort` in `config-remote.ts` owns construction; this module never
 * imports back into that module.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/config/credential
 */

import type { CredentialConfig } from '../../config-port.ts'
import { SupersededReadError } from '../../read-error.ts'
import type { RemoteConfigWriteLifetime } from '../config-write-lifetime.ts'
import {
  parsePiTuiCredentialRecordKey,
  parsePiTuiCredentialRecordList,
  type CredentialRecordMetadata,
  type PiTuiCredentialRecordsNamespace,
} from '../pi-tui-credential-records-contract.ts'
import type { RemoteConnectionGeneration, RemoteConnectionGenerationSource } from '../session-reader-remote.ts'
import { remoteFailureCode, remoteFailureMessage } from '../write-failure.ts'
import { settledResult } from './shared.ts'
import type { RemoteConfigEventsSource, RemoteCredentialsRemotes } from './shared.ts'

/* ------------------------------------------------------------------------- *
 * Credentials (references and stored records).
 * ------------------------------------------------------------------------- */

/** The stable code of a record delete whose Host settlement the Client could
 *  not observe. The outcome is UNKNOWN: the Host may have committed the delete,
 *  so nothing may claim it failed and nothing may retry it automatically. */
export const RECORD_DELETE_UNCONFIRMED_CODE = 'RECORD_DELETE_UNCONFIRMED'

/** One record delete that was dispatched but never settled observably.
 *
 *  The UI reads the stable `code` structurally (never this class), so the
 *  presentation layer stays independent of the Remote adapter. */
export class RecordDeleteUnconfirmedError extends Error {
  readonly code = RECORD_DELETE_UNCONFIRMED_CODE

  constructor(detail: string) {
    super(`the stored credential record delete outcome is unconfirmed: ${detail}`)
    this.name = 'RecordDeleteUnconfirmedError'
  }
}

export class RemoteCredentialConfig implements CredentialConfig {
  private readonly credentials: RemoteCredentialsRemotes
  private readonly records: PiTuiCredentialRecordsNamespace | undefined
  private readonly generation: RemoteConnectionGenerationSource
  private readonly on: RemoteConfigEventsSource['$on']
  private readonly writeLifetime: RemoteConfigWriteLifetime
  /** Every active listener subscription, so dispose() releases them once. */
  private readonly active = new Set<() => void>()

  constructor(
    credentials: RemoteCredentialsRemotes,
    records: PiTuiCredentialRecordsNamespace | undefined,
    on: RemoteConfigEventsSource['$on'],
    generation: RemoteConnectionGenerationSource,
    writeLifetime: RemoteConfigWriteLifetime,
  ) {
    this.credentials = credentials
    this.records = records
    this.on = on
    this.generation = generation
    this.writeLifetime = writeLifetime
  }

  available(): boolean {
    return this.generation.getSnapshot() !== undefined
  }

  /**
   * The generation fence for READ results: a Remote async read must re-check
   * the Connection generation before it can mutate visible state, so a
   * describe that completed against a replaced Host is never presented as
   * the current configuration.
   *
   * It is NOT applied to the credential WRITES: once `set`/`unset` has been
   * dispatched, its settlement is a real Host fact classified from the Host
   * result alone (frozen §9.1 "Host settlements stay real"; M3-6 PR2 §16.3
   * "DO NOT reinterpret solely from B"). A generation replacement after
   * dispatch loses only the old surface's presentation ownership.
   */
  private fence(captured: RemoteConnectionGeneration | undefined): void {
    if (captured === undefined || !Object.is(captured, this.generation.getSnapshot())) {
      throw new SupersededReadError('the credential result belongs to a replaced Connection generation')
    }
  }

  /**
   * The PRE-dispatch gate for the credential writes: with no current
   * Connection generation the write provably never left (§9.3 pre-dispatch
   * unavailable). Nothing is checked after dispatch.
   */
  private requireDispatchableGeneration(): void {
    if (this.generation.getSnapshot() === undefined) {
      throw new SupersededReadError('the credential write was not dispatched: no current Connection generation')
    }
  }

  async setReference(ref: string, secret: string): Promise<void> {
    this.requireDispatchableGeneration()
    // Accepted-work lifetime: a dispatched credential write is persisted Host
    // configuration too, so the Client reload gate must observe it.
    const endWrite = this.writeLifetime.begin()
    try {
      const result = await settledResult(this.credentials.set(ref, secret))
      // DISPATCHED: the Host result is the settlement authority — never
      // reclassified because the transport generation rolled over.
      if (!result.ok) throw new Error(`credentials.set(${ref}) failed: ${remoteFailureMessage(result.error)}`)
    } finally {
      endWrite()
    }
  }

  async unsetReference(ref: string): Promise<void> {
    this.requireDispatchableGeneration()
    const endWrite = this.writeLifetime.begin()
    try {
      const result = await settledResult(this.credentials.unset(ref))
      if (!result.ok) throw new Error(`credentials.unset(${ref}) failed: ${remoteFailureMessage(result.error)}`)
    } finally {
      endWrite()
    }
  }

  async describeReference(ref: string): Promise<{ configured: boolean; source?: string }> {
    const captured = this.generation.getSnapshot()
    const result = await settledResult(this.credentials.describe([ref]))
    // A read from a replaced Host must not be presented as the current
    // configuration (the /logout picker degrades a throwing describe to
    // "not configured" — fail closed, never a stale row).
    this.fence(captured)
    if (!result.ok) throw new Error(`credentials.describe(${ref}) failed: ${remoteFailureMessage(result.error)}`)
    const info = result.value?.[ref]
    if (info === undefined) return { configured: false }
    return {
      configured: info.configured === true,
      ...typeof info.source === 'string' ? { source: info.source } : {},
    }
  }

  /**
   * The official generated reference Remote never enumerates or deletes stored
   * RECORDS (`credentials/describe|set|unset` address REFERENCE names only, and
   * the two key grammars are disjoint). M6-1 F7B adds the private
   * `piTuiCredentialRecords` namespace for exactly those two operations: a
   * mounted namespace is the CAPABILITY, and the Host's official
   * `ctx.credentials` store remains the metadata/delete authority. Without the
   * namespace this method still REJECTS with a truthful message rather than
   * faking an empty list.
   */
  async listRecords(): Promise<readonly { key: string; kind?: string }[]> {
    const records = this.requireRecordsNamespace()
    // The read belongs to the Host that answers it: with no current Connection
    // generation there is nothing to ask, and a result that completes after a
    // replacement must never be presented as the current Host's list.
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      throw new SupersededReadError('the stored credential record list was not read: no current Connection generation')
    }
    const result = await settledResult(records.list())
    // The fence runs BEFORE the result branch: an OLD empty list, an old
    // failure and an old success are all equally superseded.
    this.fence(captured)
    if (!result.ok) {
      throw new Error(`piTuiCredentialRecords.list failed: ${remoteFailureMessage(result.error)}`)
    }
    // Detached, exact metadata only: any extra field or invalid row fails the
    // whole result instead of being filtered into a false "complete" list.
    const metadata: readonly CredentialRecordMetadata[] = parsePiTuiCredentialRecordList(result.value)
    return metadata
  }

  recordsSupported(): boolean {
    // The mounted private namespace IS the capability. It is NOT a claim that
    // the Host store has records, that the Host is online, or that a delete can
    // succeed: a mounted namespace whose read fails stays SUPPORTED with a
    // failed read (the UI must not turn that into "cannot list records").
    return this.records !== undefined
  }

  /**
   * Delete exactly one record through the official Host store.
   *
   * The key is validated against the official wire grammar BEFORE dispatch, so
   * an invalid key is never sent. Once dispatched, the call is bracketed by the
   * accepted-write lifetime (a Client reload must observe it), made EXACTLY
   * once, and never replayed. Only a definite pre-invocation refusal
   * (`gateway/bad-request`) may be reported as a normal failure; a lost ACK,
   * `gateway/cancelled`, `gateway/internal`, a transport throw or a result
   * rejection all leave the commit unproven and surface as
   * `RECORD_DELETE_UNCONFIRMED`.
   */
  async deleteRecord(key: string): Promise<void> {
    const records = this.requireRecordsNamespace()
    const exact = parsePiTuiCredentialRecordKey(key)
    this.requireDispatchableGeneration()
    const endWrite = this.writeLifetime.begin()
    try {
      const result = await settledResult(records.delete(exact))
      if (result.ok) return
      const code = remoteFailureCode(result.error)
      const message = remoteFailureMessage(result.error)
      if (code === 'gateway/bad-request') {
        throw new Error(`piTuiCredentialRecords.delete(${exact}) was rejected: ${message}`)
      }
      throw new RecordDeleteUnconfirmedError(message)
    } finally {
      // Every path — success, definite refusal, unconfirmed, throw — releases
      // the accepted-write lifetime exactly once.
      endWrite()
    }
  }

  /** The mounted record namespace, or the truthful capability refusal. */
  private requireRecordsNamespace(): PiTuiCredentialRecordsNamespace {
    const records = this.records
    if (records === undefined) {
      throw new Error(
        'the Remote credentials backend cannot address stored credential records: the private record namespace is not mounted',
      )
    }
    return records
  }

  onChanged(listener: () => void): () => void {
    let disposed = false
    const offReference = this.on('credentials/reference-updated', () => { listener() })
    const offRecord = this.on('credentials/record-updated', () => { listener() })
    const unsubscribe = (): void => {
      // Disposed EXACTLY once: the returned disposer and dispose() may both
      // run (teardown plus a caller's own cleanup) and must not double-off.
      if (disposed) return
      disposed = true
      offReference()
      offRecord()
      this.active.delete(unsubscribe)
    }
    this.active.add(unsubscribe)
    return unsubscribe
  }

  /** Release every active listener subscription exactly once. */
  dispose(): void {
    for (const unsubscribe of [...this.active]) unsubscribe()
  }
}
