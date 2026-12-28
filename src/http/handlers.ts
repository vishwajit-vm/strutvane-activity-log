/**
 * The two read-only endpoints (RFC §6):
 *
 * - `GET <path>`: the feed, for whoever the `ActivityLog` policy's `viewAny` admits;
 * - `GET <path>/{subjectType}/{subjectId}`: one record's history, for whoever may `view` the live
 *   record under its model's policy.
 *
 * **Deny by default, without enumeration:** for the history, an unlisted table, a malformed id, a
 * missing record, another tenant's record, a model without a policy and a policy that says no all
 * answer the same `404 activity_log_not_found`, so a caller can't learn which records exist.
 *
 * **Tenancy:** both run in the request's tenant scope (the app sets it); the ORM adds the tenant
 * condition and PostgreSQL's RLS sees the tenant. A request without a tenant in a tenancy app is
 * `403 activity_log_tenant_required` (the ORM refuses to read a tenant table without one).
 *
 * **Field-level read rules** of each subject's policy are applied to every entry's changes.
 *
 * @module
 */
import type { AuthUser, HttpContext, PolicyRegistry } from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import type { AttributeChange } from '../changes.ts'
import { ActivityLogError, isActivityLogError, isTenantRequired } from '../errors.ts'
import { KEY_TEXT, modelNameFor } from '../names.ts'
import { type ModelRow, type RowModel, rowModel } from '../orm.ts'
import { mayOnRecord, mayReadFeed, readableFields } from '../policy.ts'
import type { ActivitySettings } from '../settings.ts'
import type { ActivityStore, EntryPage, StoredEntry } from '../store.ts'
import { parseFeedQuery, parseHistoryQuery } from './query.ts'
import { json, problem, problemFrom } from './respond.ts'

/**
 * What the handlers need.
 *
 * @example
 * createHandlers({ settings, store, policies: () => app.make(PolicyRegistryToken), logger })
 */
export interface HandlerOptions {
  readonly settings: ActivitySettings
  readonly store: ActivityStore
  /** The app's policy registry, resolved per request. */
  readonly policies: () => PolicyRegistry
  readonly logger: Logger
}

/**
 * The route handlers.
 *
 * @example
 * router.get('/', handlers.feed)
 */
export interface ActivityHandlers {
  feed(ctx: HttpContext): Promise<Response>
  history(ctx: HttpContext): Promise<Response>
}

/**
 * One entry as the API serves it.
 *
 * @example
 * const entry: EntryView = { id: '1', log: 'default', event: 'created', subject: null, causer: null, request_id: null, description: null, changes: {}, logged_at: '2026-12-13T00:00:00.000Z' }
 */
export interface EntryView {
  readonly id: string
  readonly log: string
  readonly event: string
  readonly subject: { readonly type: string; readonly id: string } | null
  readonly causer: { readonly type: string; readonly id: string } | null
  readonly request_id: string | null
  readonly description: string | null
  readonly changes: Readonly<Record<string, AttributeChange>>
  readonly old_known?: false
  readonly soft?: boolean
  readonly truncated?: true
  readonly properties?: unknown
  readonly logged_at: string
}

/**
 * Build the handlers (see the module docs).
 *
 * @example
 * const handlers = createHandlers(options)
 */
export function createHandlers(options: HandlerOptions): ActivityHandlers {
  const subjects = new Map<string, RowModel>()
  let lastLoadWarning = Number.NEGATIVE_INFINITY
  const subjectModel = (table: string): RowModel => {
    let model = subjects.get(table)
    if (model === undefined) {
      // A plain model over the table: the app's own class isn't reachable from a table name on
      // 0.4.2 (RFC §9 gap 6). Columns are properties, so a policy reading fields works; one
      // calling methods of the app's class throws, which denies.
      model = rowModel(table)
      subjects.set(table, model)
    }
    return model
  }
  const modelName = (table: string): string =>
    options.settings.models[table]?.model ?? modelNameFor(table)

  const serve = async (work: () => Promise<Response>): Promise<Response> => {
    try {
      return await work()
    } catch (error) {
      if (isActivityLogError(error)) return problemFrom(error)
      if (isTenantRequired(error)) return problem('activity_log_tenant_required')
      options.logger.warn('activity-log: a read failed', {
        error: error instanceof Error ? error.name : typeof error,
      })
      return problem('activity_log_unavailable')
    }
  }

  const present = async (page: EntryPage, user: AuthUser | null): Promise<Response> => {
    const registry = options.policies()
    const fields = new Map<string, readonly string[] | undefined>()
    const data: EntryView[] = []
    for (const entry of page.data) {
      let readable: readonly string[] | undefined
      if (entry.subjectType !== undefined) {
        if (!fields.has(entry.subjectType))
          fields.set(
            entry.subjectType,
            await readableFields(registry, modelName(entry.subjectType), user),
          )
        readable = fields.get(entry.subjectType)
      }
      data.push(view(entry, readable))
    }
    return json(200, { data, next_cursor: page.nextCursor })
  }

  return {
    feed: (ctx) =>
      serve(async () => {
        if (ctx.user === null) return problem('activity_log_unauthenticated')
        if (!(await mayReadFeed(options.policies(), ctx.user)))
          return problem('activity_log_forbidden')
        const query = parseFeedQuery(ctx.query)
        return present(await options.store.page(query.filters, query.cursor, query.limit), ctx.user)
      }),
    history: (ctx) =>
      serve(async () => {
        if (ctx.user === null) return problem('activity_log_unauthenticated')
        const table = ctx.param('subjectType')
        const id = ctx.param('subjectId')
        const query = parseHistoryQuery(ctx.query)
        if (!Object.hasOwn(options.settings.models, table) || !KEY_TEXT.test(id))
          throw new ActivityLogError('activity_log_not_found')
        // Every failure before the page is read (no tenant, a key the engine can't compare, a
        // broken policy) is the same 404: the answer must not say which tables are recorded.
        let record: ModelRow | undefined
        try {
          record = await subjectModel(table).query().withTrashed().find(keyValue(id))
        } catch (error) {
          // At most once a minute: a client can cause this at will (a malformed key).
          const now = Date.now()
          if (!isTenantRequired(error) && now - lastLoadWarning >= 60_000) {
            lastLoadWarning = now
            options.logger.warn('activity-log: a subject could not be loaded', {
              table,
              error: error instanceof Error ? error.name : typeof error,
            })
          }
          throw new ActivityLogError('activity_log_not_found')
        }
        if (record === undefined) throw new ActivityLogError('activity_log_not_found')
        const registry = options.policies()
        const name = modelName(table)
        // A trashed record is bound only for `restore` by the framework's own controllers, so its
        // history needs `restore` too: `view` alone may be written for live records only.
        const trashed = record['deleted_at'] !== null && record['deleted_at'] !== undefined
        const allowed =
          (await mayOnRecord(registry, name, 'view', ctx.user, record)) &&
          (!trashed || (await mayOnRecord(registry, name, 'restore', ctx.user, record)))
        if (!allowed) throw new ActivityLogError('activity_log_not_found')
        const page = await options.store.page(
          { ...query.filters, subjectType: table, subjectId: id },
          query.cursor,
          query.limit,
        )
        return present(page, ctx.user)
      }),
  }
}

/** Integer keys as numbers (so every engine compares them as integers), anything else as text. */
function keyValue(id: string): string | number {
  return /^[1-9][0-9]{0,14}$/.test(id) ? Number(id) : id
}

/**
 * An entry as served: the snapshot is never part of it, and changes to fields the reader may not
 * read are left out. When the subject's policy limits the readable fields, the same limit applies
 * to a custom entry's properties, and its free-text description (which could quote anything) is
 * left out.
 *
 * @example
 * view(entry, ['status'])
 */
export function view(entry: StoredEntry, readable: readonly string[] | undefined): EntryView {
  const changes = Object.fromEntries(
    Object.entries(entry.properties.changes ?? {}).filter(
      ([name]) => readable === undefined || readable.includes(name),
    ),
  )
  const p = entry.properties
  return {
    id: entry.id,
    log: entry.log,
    event: entry.event,
    subject:
      entry.subjectType === undefined || entry.subjectId === undefined
        ? null
        : { type: entry.subjectType, id: entry.subjectId },
    causer:
      entry.causerType === undefined || entry.causerId === undefined
        ? null
        : { type: entry.causerType, id: entry.causerId },
    request_id: entry.requestId ?? null,
    description: readable === undefined ? (entry.description ?? null) : null,
    changes,
    ...(p.old_known === false ? { old_known: false as const } : {}),
    ...(typeof p.soft === 'boolean' ? { soft: p.soft } : {}),
    ...(p.truncated === true ? { truncated: true as const } : {}),
    ...(p.custom === undefined ? {} : { properties: limited(p.custom, readable) }),
    logged_at: new Date(entry.loggedAt).toISOString(),
  }
}

/** Custom properties limited to the readable fields (anything that isn't an object goes). */
function limited(custom: unknown, readable: readonly string[] | undefined): unknown {
  if (readable === undefined) return custom
  if (typeof custom !== 'object' || custom === null || Array.isArray(custom)) return {}
  return Object.fromEntries(Object.entries(custom).filter(([name]) => readable.includes(name)))
}
