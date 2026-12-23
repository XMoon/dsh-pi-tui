/**
 * Service-lifetime registry for Advanced companion panels. Descriptors are
 * canonical `ext:<owner>/<id>` entries addressable from /settings, while the
 * uid-qualified owner identity rides the shared ExtensionLedger health slot.
 * @module @xmoon76/dsh-pi-tui/extension/companion-panel-registry
 */

import type {
  AdvancedCompanionPanelContribution,
  AdvancedCompanionPanelOpenResult,
  AdvancedCompanionPanelSlotClass,
  AdvancedOpenCompanionPanelOptions,
} from '../advanced-types.ts'

const PLUGIN_PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const UNSAFE_CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/u

export interface RegisteredCompanionPanelDescriptor {
  readonly panelId: string
  readonly source: 'plugin'
  /** Stable plugin owner used for /settings grouping. */
  readonly owner: string
  readonly label: string
  readonly description?: string
  readonly slotClass: AdvancedCompanionPanelSlotClass
  readonly order: number
}

export interface RegisteredCompanionPanelRecord {
  readonly id: string
  readonly descriptor: RegisteredCompanionPanelDescriptor
  /** uid-qualified Cordis owner identity. */
  readonly owner: string
  readonly stableOwner: string
  readonly create: AdvancedCompanionPanelContribution['create']
  readonly registrationGeneration: number
}

export interface CompanionPanelRegistrationInput {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly slotClass?: AdvancedCompanionPanelSlotClass
  readonly order?: number
  readonly create: AdvancedCompanionPanelContribution['create']
  readonly owner: string
  readonly stableOwner: string
}

export interface CompanionPanelHealthRef {
  readonly slot: 'advanced.companion.panel'
  readonly id: string
  readonly owner: string
}

export interface CompanionPanelOpenRequest {
  readonly record: RegisteredCompanionPanelRecord
  readonly options?: AdvancedOpenCompanionPanelOptions
  readonly healthRef: CompanionPanelHealthRef
}

export interface CompanionPanelHostSeam {
  openPanel(request: CompanionPanelOpenRequest): Promise<AdvancedCompanionPanelOpenResult>
  closePanel(panelId: string, registrationGeneration: number, reason: 'plugin-unloaded' | 'disposed'): void
}

export class CompanionPanelRegistry {
  private readonly records = new Map<string, RegisteredCompanionPanelRecord>()
  private readonly listeners = new Set<() => void>()
  private nextGeneration = 0
  private readonly onInvalidate: () => void

  constructor(onInvalidate: () => void = () => {}) {
    this.onInvalidate = onInvalidate
  }

  register(input: CompanionPanelRegistrationInput): RegisteredCompanionPanelRecord {
    const stableOwner: unknown = input.stableOwner
    if (
      typeof stableOwner !== 'string'
      || stableOwner.length === 0
      || stableOwner !== stableOwner.trim()
      || UNSAFE_CONTROL_CHARS.test(stableOwner)
    ) {
      throw new Error('companion panel stable owner must be a non-empty trimmed string without control characters')
    }
    const id: unknown = input.id
    if (
      typeof id !== 'string'
      || !PLUGIN_PANEL_ID_PATTERN.test(id)
      || UNSAFE_CONTROL_CHARS.test(id)
    ) {
      throw new Error('companion panel id must be a canonical lowercase id (a-z, 0-9, ".", "_", "-", max 64 chars)')
    }
    const label: unknown = input.label
    if (typeof label !== 'string' || label.trim().length === 0 || label.length > 80) {
      throw new Error('companion panel label must be a non-empty string of at most 80 characters')
    }
    const description: unknown = input.description
    if (description !== undefined && (typeof description !== 'string' || description.length > 200)) {
      throw new Error('companion panel description must be a string of at most 200 characters')
    }
    const slotClass = input.slotClass ?? 'readonly-inspector'
    if (slotClass !== 'readonly-inspector' && slotClass !== 'interactive') {
      throw new Error('companion panel slotClass must be "readonly-inspector" or "interactive"')
    }
    const order = input.order ?? 100
    if (typeof order !== 'number' || !Number.isFinite(order)) {
      throw new Error('companion panel order must be a finite number')
    }
    const create: unknown = input.create
    if (typeof create !== 'function') {
      throw new Error('companion panel create must be a function')
    }
    const panelId = `ext:${encodeURIComponent(stableOwner)}/${encodeURIComponent(id)}`
    if (this.records.has(panelId)) {
      throw new Error(`companion panel "${panelId}" is already registered`)
    }
    const descriptor: RegisteredCompanionPanelDescriptor = Object.freeze({
      panelId,
      source: 'plugin',
      owner: stableOwner,
      label,
      ...(description === undefined ? {} : { description }),
      slotClass,
      order,
    })
    const record: RegisteredCompanionPanelRecord = Object.freeze({
      id,
      descriptor,
      owner: input.owner,
      stableOwner,
      create: create as AdvancedCompanionPanelContribution['create'],
      registrationGeneration: ++this.nextGeneration,
    })
    this.records.set(panelId, record)
    this.notify()
    this.onInvalidate()
    return record
  }

  unregister(panelId: string, registrationGeneration: number): boolean {
    const record = this.records.get(panelId)
    if (record === undefined || record.registrationGeneration !== registrationGeneration) return false
    this.records.delete(panelId)
    this.notify()
    this.onInvalidate()
    return true
  }

  list(): readonly RegisteredCompanionPanelDescriptor[] {
    return [...this.records.values()]
      .map(record => record.descriptor)
      .sort((left, right) => {
        if (left.order !== right.order) return left.order - right.order
        return left.panelId < right.panelId ? -1 : left.panelId > right.panelId ? 1 : 0
      })
  }

  get(panelId: string): RegisteredCompanionPanelDescriptor | undefined {
    return this.records.get(panelId)?.descriptor
  }

  getRecord(panelId: string): RegisteredCompanionPanelRecord | undefined {
    return this.records.get(panelId)
  }

  ownerOf(panelId: string): string | undefined {
    return this.records.get(panelId)?.owner
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // A failing /settings or catalog subscriber must not block registration teardown.
      }
    }
  }
}
