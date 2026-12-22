/**
 * The one bridge from the framework's ORM to the narrow shapes this package uses.
 *
 * **Why a bridge?** `Model(table)` is typed against the app's generated `TableRegistry`, which a
 * package can't see (and must not augment: the app's own generated types declare
 * `activity_log` too, and two declarations would conflict). So the package calls `Model` through
 * this one audited cast and describes only the members it calls. At runtime it is the real ORM:
 * tenant scope, row-level security on PostgreSQL, casts, connection per app.
 *
 * @module
 */
import { type Connection, Model } from '@strutvane/framework/database'

/** A row as a model instance: its columns as properties. */
export type ModelRow = Readonly<Record<string, unknown>>

/**
 * The query-builder members this package uses.
 *
 * @example
 * const latest = await Entry.query().where('subject_type', 'invoices').orderBy('id', 'desc').first()
 */
export interface RowQuery {
  where(column: string, value: unknown): RowQuery
  where(column: string, operator: '<' | '<=' | '>' | '>=' | '=', value: unknown): RowQuery
  whereNotNull(column: string): RowQuery
  orderBy(column: string, direction: 'asc' | 'desc'): RowQuery
  limit(count: number): RowQuery
  withTrashed(): RowQuery
  get(): Promise<ModelRow[]>
  first(): Promise<ModelRow | undefined>
  find(key: unknown): Promise<ModelRow | undefined>
}

/**
 * The model-class members this package uses.
 *
 * @example
 * await Entry.forceCreate({ event: 'updated' })
 */
export interface RowModel {
  readonly table: string
  readonly name: string
  query(): RowQuery
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<ModelRow>
  metadata(): { readonly softDeletes?: boolean }
  /** The table's facts from the app's schema snapshot (its real columns, soft deletes). */
  info(): { readonly columns: ReadonlyMap<string, unknown>; readonly softDeletes: boolean }
  /** The connection the model uses right now (the current app's). */
  connection(): Connection
}

type UntypedModel = (table: string, options?: Readonly<Record<string, unknown>>) => RowModel

/**
 * A model class for `table` (the real ORM `Model`), described by {@link RowModel}.
 *
 * @example
 * const Entry = rowModel('activity_log', { hidden: ['snapshot'] })
 */
export function rowModel(table: string, options?: Readonly<Record<string, unknown>>): RowModel {
  return (Model as unknown as UntypedModel)(table, options)
}
