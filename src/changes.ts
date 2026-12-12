/**
 * Turns one model event into what an entry stores: the changed attributes (old → new) and the
 * snapshot the next entry derives its "old" values from.
 *
 * **Why a snapshot?** The framework's model events carry the row after the change and the names
 * of the changed columns, not their previous values (RFC §3, framework gap 2). So every entry
 * keeps a redacted copy of the loggable attributes, and the old value of an attribute is the one
 * in the previous entry's snapshot for the same record. With no previous entry (a row older than
 * the log), the change is kept with `old` absent and `old_known: false`, never a guess.
 *
 * What is loggable, in order: the attribute name is an identifier (`isAttributeName`); it is in
 * the model's `only` list (when there is one); it is not in `except` or the global `ignore` list;
 * it is not the key (`id`, already the subject) or the tenant column; it is one of the table's
 * real columns (never a loaded relation or count). Values then go through the redactor. Hidden columns never arrive:
 * the event's `record` is the model's `toJSON()`.
 *
 * @module
 */
import { isAttributeName } from './names.ts'
import { ELIDED, type Redactor } from './redact.ts'
import type { ModelVerb } from './settings.ts'

/** Most characters an entry's serialized `properties` may take before values are elided. */
export const MAX_PROPERTIES = 16_000

/** Most characters a serialized snapshot may take before its values are elided. */
export const MAX_SNAPSHOT = 16_000

/**
 * One attribute's change. `old` is absent when it isn't known (or for `created`), `new` for
 * `deleted`.
 *
 * @example
 * const change: AttributeChange = { old: 'draft', new: 'sent' }
 */
export interface AttributeChange {
  readonly old?: unknown
  readonly new?: unknown
}

/**
 * What an entry's `properties` column holds.
 *
 * @example
 * const properties: EntryProperties = { changes: { status: { old: 'draft', new: 'sent' } } }
 */
export interface EntryProperties {
  /** The changed attributes (model events). */
  readonly changes?: Readonly<Record<string, AttributeChange>>
  /** `false` when the previous values could not be known (no earlier entry for the record). */
  readonly old_known?: false
  /** `deleted` only: `true` for a soft delete. */
  readonly soft?: boolean
  /** Values were too large and were replaced by `[…]` (names kept). */
  readonly truncated?: true
  /** `activity()` only: the redacted properties given. */
  readonly custom?: unknown
}

/** A redacted copy of a record's loggable attributes. */
export type Snapshot = Readonly<Record<string, unknown>>

/**
 * The rules for one table.
 *
 * @example
 * const rules: CaptureRules = { only: undefined, except: new Set(), ignore: new Set(['updated_at']), tenantColumn: 'tenant_id', redactor }
 */
export interface CaptureRules {
  /**
   * The table's real columns. A model's `toJSON()` also carries loaded relations and counts
   * (`customer`, `lines_count`): those belong to other models and their policies, so only real
   * columns are ever stored. `undefined` (unit tests) skips this check.
   */
  readonly columns?: ReadonlySet<string> | undefined
  readonly only: ReadonlySet<string> | undefined
  readonly except: ReadonlySet<string>
  readonly ignore: ReadonlySet<string>
  readonly tenantColumn: string | undefined
  readonly redactor: Redactor
}

/**
 * The part of a model event this module reads.
 *
 * @example
 * const event: CapturedEvent = { record: { id: 1, status: 'sent' }, changed: ['status'] }
 */
export interface CapturedEvent {
  readonly record: Readonly<Record<string, unknown>>
  readonly changed?: readonly string[]
  readonly soft?: boolean
}

/**
 * What an entry stores for a model event.
 *
 * @example
 * const built: BuiltChange = { properties: {}, snapshot: {} }
 */
export interface BuiltChange {
  readonly properties: EntryProperties
  readonly snapshot: Snapshot
}

/**
 * Is `name` an attribute these rules store?
 *
 * @example
 * isLoggable('status', rules) // true
 */
export function isLoggable(name: string, rules: CaptureRules): boolean {
  if (!isAttributeName(name)) return false
  if (rules.columns !== undefined && !rules.columns.has(name)) return false
  if (rules.only !== undefined && !rules.only.has(name)) return false
  if (rules.except.has(name) || rules.ignore.has(name)) return false
  // The key is the entry's subject_id already; the tenant column is the entry's own column.
  return name !== 'id' && name !== rules.tenantColumn && name !== 'tenant_id'
}

/**
 * The redacted, bounded snapshot of a record under `rules`.
 *
 * @example
 * snapshotOf({ id: 1, status: 'sent', api_key: 'x' }, rules) // { id: 1, status: 'sent', api_key: '[REDACTED]' }
 */
export function snapshotOf(
  record: Readonly<Record<string, unknown>>,
  rules: CaptureRules,
): Snapshot {
  const entries: [string, unknown][] = []
  for (const name of Object.keys(record)) {
    if (!isLoggable(name, rules)) continue
    const redacted = rules.redactor.value({ [name]: record[name] }) as Record<string, unknown>
    entries.push([name, redacted[name]])
  }
  const snapshot = Object.fromEntries(entries)
  if (JSON.stringify(snapshot).length <= MAX_SNAPSHOT) return snapshot
  return Object.fromEntries(entries.map(([name]) => [name, ELIDED]))
}

/**
 * What to store for a model event, or `undefined` when nothing loggable changed (an update of
 * only `updated_at` or of hidden columns writes no entry).
 *
 * @example
 * buildChange('updated', { record: { id: 1, status: 'sent' }, changed: ['status'] }, { id: 1, status: 'draft' }, rules)
 * // { properties: { changes: { status: { old: 'draft', new: 'sent' } } }, snapshot: { id: 1, status: 'sent' } }
 */
export function buildChange(
  verb: ModelVerb,
  event: CapturedEvent,
  previous: Snapshot | undefined,
  rules: CaptureRules,
): BuiltChange | undefined {
  const snapshot = snapshotOf(event.record, rules)
  const names = Object.keys(snapshot)
  let changes: Record<string, AttributeChange>
  switch (verb) {
    case 'created':
      changes = Object.fromEntries(names.map((name) => [name, { new: snapshot[name] }]))
      break
    case 'deleted':
      changes = Object.fromEntries(names.map((name) => [name, { old: snapshot[name] }]))
      break
    case 'updated': {
      const changed = (event.changed ?? []).filter((name) => Object.hasOwn(snapshot, name))
      if (changed.length === 0) return undefined
      changes = Object.fromEntries(
        changed.map((name) => [
          name,
          previous !== undefined && Object.hasOwn(previous, name)
            ? { old: previous[name], new: snapshot[name] }
            : { new: snapshot[name] },
        ]),
      )
      break
    }
    case 'restored':
      changes = {}
      break
  }
  const properties: EntryProperties = {
    changes,
    ...(verb === 'updated' && previous === undefined ? { old_known: false as const } : {}),
    ...(verb === 'deleted' ? { soft: event.soft === true } : {}),
  }
  return { properties: bounded(properties), snapshot }
}

/**
 * `properties` within {@link MAX_PROPERTIES}: over it, every value becomes `[…]` (the attribute
 * names stay, so the entry still says what changed) and `truncated: true` is set.
 *
 * @example
 * bounded({ changes: { notes: { new: 'x'.repeat(20_000) } } }).truncated // true
 */
export function bounded(properties: EntryProperties): EntryProperties {
  if (JSON.stringify(properties).length <= MAX_PROPERTIES) return properties
  const changes = Object.fromEntries(
    Object.entries(properties.changes ?? {}).map(([name, change]) => [
      name,
      {
        ...(Object.hasOwn(change, 'old') ? { old: ELIDED } : {}),
        ...(Object.hasOwn(change, 'new') ? { new: ELIDED } : {}),
      },
    ]),
  )
  return {
    ...properties,
    changes,
    ...(properties.custom === undefined ? {} : { custom: ELIDED }),
    truncated: true,
  }
}
