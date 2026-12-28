/**
 * The `activity_log` table: writing entries, finding the previous snapshot of a record, reading
 * pages, and pruning.
 *
 * Every read and write goes through the framework's ORM (`ActivityEntry`, a model over
 * `activity_log`), so in a tenancy app the tenant scope applies on every engine and PostgreSQL's
 * row-level security sees the tenant (ADR-0007). The one hand-written statement, the prune
 * `DELETE`, names its tenant explicitly and is marked with `unsafeRaw` (a reason for the audit
 * log), because the ORM has no bulk delete.
 *
 * Times are epoch milliseconds in `logged_at` (`BIGINT`), so pruning compares integers on every
 * engine. Ids are auto-increment: their order is the insert order, which the history and the
 * cursor rely on.
 *
 * @module
 */
import { sql, unsafeRaw } from '@strutvane/framework/database'
import type { EntryProperties, Snapshot } from './changes.ts'
import { type ModelRow, type RowModel, type RowQuery, rowModel } from './orm.ts'

/** The table name. */
export const ENTRIES_TABLE = 'activity_log'

/** Most entries one page returns. */
export const MAX_LIMIT = 100

/** Entries one page returns when no limit is given. */
export const DEFAULT_LIMIT = 25

/**
 * A new entry, as the recorder and `activity()` build it (already redacted).
 *
 * @example
 * const entry: NewEntry = { log: 'default', event: 'updated', subjectType: 'invoices', subjectId: '42', causerType: 'user', causerId: '7', requestId: undefined, description: undefined, properties: {}, snapshot: undefined, loggedAt: Date.now() }
 */
export interface NewEntry {
  readonly log: string
  readonly event: string
  readonly subjectType: string | undefined
  readonly subjectId: string | undefined
  readonly causerType: string | undefined
  readonly causerId: string | undefined
  readonly requestId: string | undefined
  readonly description: string | undefined
  readonly properties: EntryProperties
  readonly snapshot: Snapshot | undefined
  readonly loggedAt: number
}

/**
 * A stored entry, as the API serves it (the snapshot is never part of it).
 *
 * @example
 * const entry: StoredEntry = { id: '1', log: 'default', event: 'created', subjectType: 'invoices', subjectId: '42', causerType: 'user', causerId: '7', requestId: undefined, description: undefined, properties: { changes: {} }, loggedAt: 0 }
 */
export interface StoredEntry {
  readonly id: string
  readonly log: string
  readonly event: string
  readonly subjectType: string | undefined
  readonly subjectId: string | undefined
  readonly causerType: string | undefined
  readonly causerId: string | undefined
  readonly requestId: string | undefined
  readonly description: string | undefined
  readonly properties: EntryProperties
  readonly loggedAt: number
}

/**
 * Filters for a page of entries. Every value has been validated by the query parser.
 *
 * @example
 * const filters: EntryFilters = { subjectType: 'invoices', subjectId: '42' }
 */
export interface EntryFilters {
  readonly subjectType?: string
  readonly subjectId?: string
  readonly causerId?: string
  readonly event?: string
  readonly log?: string
  /** `logged_at >= since` (epoch ms). */
  readonly since?: number
  /** `logged_at < until` (epoch ms). */
  readonly until?: number
}

/**
 * One page, newest first.
 *
 * @example
 * const page: EntryPage = { data: [], nextCursor: null }
 */
export interface EntryPage {
  readonly data: readonly StoredEntry[]
  /** The id to pass as `cursor` for the next page, or `null` on the last page. */
  readonly nextCursor: string | null
}

/**
 * The store over `activity_log`.
 *
 * @example
 * const store = new ActivityStore()
 * await store.insert(entry)
 */
export class ActivityStore {
  readonly #model: RowModel

  constructor(model: RowModel = rowModel(ENTRIES_TABLE, { hidden: ['snapshot'] })) {
    this.#model = model
  }

  /**
   * Write one entry in the current tenant (the ORM fills the tenant column).
   *
   * @example
   * await store.insert(entry)
   */
  async insert(entry: NewEntry): Promise<void> {
    await this.#model.forceCreate({
      log_name: entry.log,
      event: entry.event,
      subject_type: entry.subjectType ?? null,
      subject_id: entry.subjectId ?? null,
      causer_type: entry.causerType ?? null,
      causer_id: entry.causerId ?? null,
      request_id: entry.requestId ?? null,
      description: entry.description ?? null,
      properties: entry.properties,
      snapshot: entry.snapshot ?? null,
      logged_at: entry.loggedAt,
    })
  }

  /**
   * The snapshot of the newest entry about a record that has one, or `undefined`.
   *
   * @example
   * await store.previousSnapshot('invoices', '42') // { status: 'draft', … }
   */
  async previousSnapshot(subjectType: string, subjectId: string): Promise<Snapshot | undefined> {
    const row = await this.#model
      .query()
      .where('subject_type', subjectType)
      .where('subject_id', subjectId)
      .whereNotNull('snapshot')
      .orderBy('id', 'desc')
      .first()
    const snapshot = row === undefined ? undefined : json(row['snapshot'])
    return isRecord(snapshot) ? snapshot : undefined
  }

  /**
   * A page of entries, newest first, after `cursor` (an id from the previous page).
   *
   * @example
   * await store.page({ subjectType: 'invoices', subjectId: '42' }, undefined, 25)
   */
  async page(filters: EntryFilters, cursor: string | undefined, limit: number): Promise<EntryPage> {
    let query: RowQuery = this.#model.query()
    if (filters.subjectType !== undefined) query = query.where('subject_type', filters.subjectType)
    if (filters.subjectId !== undefined) query = query.where('subject_id', filters.subjectId)
    if (filters.causerId !== undefined) query = query.where('causer_id', filters.causerId)
    if (filters.event !== undefined) query = query.where('event', filters.event)
    if (filters.log !== undefined) query = query.where('log_name', filters.log)
    if (filters.since !== undefined) query = query.where('logged_at', '>=', filters.since)
    if (filters.until !== undefined) query = query.where('logged_at', '<', filters.until)
    if (cursor !== undefined) query = query.where('id', '<', Number(cursor))
    const rows = await query
      .orderBy('id', 'desc')
      .limit(limit + 1)
      .get()
    const page = rows.slice(0, limit).map(toStored)
    const last = page.at(-1)
    return { data: page, nextCursor: rows.length > limit && last !== undefined ? last.id : null }
  }

  /**
   * Delete entries logged before `before` (epoch ms): those of `tenantId` only when given (it is
   * the tenant row-level security sees), otherwise every entry the connection can see. Returns
   * the number deleted.
   *
   * @example
   * await store.prune(Date.now() - 365 * 86_400_000, tenantId)
   */
  async prune(
    before: number,
    tenantId: string | undefined,
    tenantColumn = 'tenant_id',
  ): Promise<number> {
    const connection = this.#model.connection()
    const table = sql.id(ENTRIES_TABLE)
    const statement =
      tenantId === undefined
        ? sql`DELETE FROM ${table} WHERE ${sql.id('logged_at')} < ${before}`
        : sql`DELETE FROM ${table} WHERE ${sql.id(tenantColumn)} = ${tenantId} AND ${sql.id('logged_at')} < ${before}`
    const result = await connection.run(
      unsafeRaw('activity-log retention', statement),
      tenantId === undefined ? {} : { tenantId },
    )
    return result.rowsAffected
  }
}

function toStored(row: ModelRow): StoredEntry {
  const properties = json(row['properties'])
  return {
    id: String(row['id']),
    log: String(row['log_name']),
    event: String(row['event']),
    subjectType: text(row['subject_type']),
    subjectId: text(row['subject_id']),
    causerType: text(row['causer_type']),
    causerId: text(row['causer_id']),
    requestId: text(row['request_id']),
    description: text(row['description']),
    properties: isRecord(properties) ? (properties as EntryProperties) : {},
    loggedAt: Number(row['logged_at']),
  }
}

function text(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value)
}

/** JSON columns come back parsed on some engines and as text on others. */
function json(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
