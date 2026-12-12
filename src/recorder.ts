/**
 * The recorder: turns the ORM's model events into entries, and writes `activity()` entries.
 *
 * **The seam (RFC §3).** For every table in `config/activity.ts` and every event it records, the
 * recorder listens to the framework's model event (`invoice.updated`, …) on the app's event bus.
 * The framework emits it after the change is committed, inside the request's (or command's) own
 * context, with the tenant and the actor stamp; the request id comes from `currentContext()`.
 *
 * **Order and old values.** Writes about one record are chained in this process (a promise per
 * record), so the "previous snapshot" each update derives its old values from is always the entry
 * written just before it here (RFC §3: across processes it can't be guaranteed).
 *
 * **Tenancy.** The entry is written inside `runWithTenant(event.tenantId)`, so the ORM fills the
 * tenant column and PostgreSQL's row-level security sees the same tenant. An event without a
 * tenant in a tenancy app (a global table) can't be stored in a tenant table: the ORM refuses it,
 * and the recorder logs that once per table (fail closed, RFC §6).
 *
 * **Failure.** Logging must never break the app: the change it describes is already committed. So
 * every listener catches its own errors and logs them (error name and code only, never a database
 * message, which can quote data), at most once a minute; known causes once per table.
 *
 * @module
 */
import type { ActorStamp, DomainEvent, Logger } from '@strutvane/framework/contracts'
import { currentContext } from '@strutvane/framework/core'
import { currentTenant, modelEventName, runWithTenant } from '@strutvane/framework/database'
import { bounded, buildChange, type CaptureRules } from './changes.ts'
import { ActivityLogError, isTenantRequired } from './errors.ts'
import { EVENT_NAME, isAttributeName, keyText, LOG_NAME, TABLE_NAME } from './names.ts'
import { rowModel } from './orm.ts'
import type { Redactor } from './redact.ts'
import type { ActivitySettings, ModelVerb } from './settings.ts'
import type { ActivityStore, NewEntry } from './store.ts'

/** Longest description stored, in characters (the column is `VARCHAR(255)`). */
export const MAX_DESCRIPTION = 255

const NO_TENANT_WARNING =
  'activity-log: changes of this table are not recorded, they have no tenant'
const NO_TENANT_FIELDS = (table: string): Readonly<Record<string, unknown>> => ({
  table,
  hint: 'In a tenancy app activity_log is a tenant table; a global table has no tenant to file its changes under.',
})

const CAUSER_TYPE = /^[a-z][a-z0-9_-]{0,31}$/
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/

/**
 * The event bus members the recorder uses.
 *
 * @example
 * recorder.attach(app.make(EventBusToken))
 */
export interface RecorderBus {
  on(type: string, listener: (event: DomainEvent<string, unknown>) => unknown): () => void
}

/**
 * What the recorder needs.
 *
 * @example
 * new ActivityRecorder({ settings, store, logger, now: () => Date.now(), tenantColumn: undefined, redactor })
 */
export interface RecorderOptions {
  readonly settings: ActivitySettings
  readonly store: ActivityStore
  readonly logger: Logger
  readonly now: () => number
  /** The app's tenant column when tenancy is on (never stored as an attribute). */
  readonly tenantColumn: string | undefined
  readonly redactor: Redactor
}

/**
 * A subject: a table and a key.
 *
 * @example
 * const subject: ActivitySubject = { type: 'invoices', id: 42 }
 */
export interface ActivitySubject {
  readonly type: string
  readonly id: string | number
}

/**
 * A custom entry, as `activity()` passes it.
 *
 * @example
 * const input: CustomEntry = { event: 'invoice.sent', subject: { type: 'invoices', id: 42 } }
 */
export interface CustomEntry {
  readonly event: string
  readonly subject?: ActivitySubject | undefined
  readonly properties?: Readonly<Record<string, unknown>> | undefined
  readonly description?: string | undefined
  readonly log?: string | undefined
  /** `null` records no causer; absent uses the current request's actor. */
  readonly causer?: ActorStamp | null | undefined
}

/** The model event payload fields the recorder reads (checked, never trusted blindly). */
interface ModelPayload {
  readonly table: string
  readonly key: unknown
  readonly record: Readonly<Record<string, unknown>>
  readonly changed?: readonly string[]
  readonly soft?: boolean
}

/**
 * The recorder (see the module docs).
 *
 * @example
 * const stop = recorder.attach(bus)
 */
export class ActivityRecorder {
  readonly #options: RecorderOptions
  readonly #rules = new Map<string, CaptureRules>()
  /** The last write per record, so writes about one record run one after another. */
  readonly #chains = new Map<string, Promise<void>>()
  /** When each tenant's old entries were last pruned (epoch ms). */
  readonly #pruned = new Map<string, number>()
  readonly #warned = new Set<string>()
  #lastFailureLog = Number.NEGATIVE_INFINITY

  constructor(options: RecorderOptions) {
    this.#options = options
    const ignore = new Set(options.settings.ignore)
    for (const [table, model] of Object.entries(options.settings.models)) {
      this.#rules.set(table, {
        only: model.only === undefined ? undefined : new Set(model.only),
        except: new Set(model.except),
        ignore,
        tenantColumn: options.tenantColumn,
        redactor: options.redactor,
      })
    }
  }

  /**
   * Listen to the model events of every configured table. Returns a function that stops.
   *
   * @example
   * const stop = recorder.attach(app.make(EventBusToken))
   */
  attach(bus: RecorderBus): () => void {
    const stops: (() => void)[] = []
    for (const [table, model] of Object.entries(this.#options.settings.models)) {
      for (const verb of model.events) {
        stops.push(bus.on(modelEventName(table, verb), (event) => this.record(table, verb, event)))
      }
    }
    return () => {
      for (const stop of stops.splice(0)) stop()
    }
  }

  /**
   * Record one model event. Never throws: failures are logged (see the module docs). Resolves when
   * the entry is written (or skipped).
   *
   * @example
   * await recorder.record('invoices', 'updated', event)
   */
  async record(table: string, verb: ModelVerb, event: DomainEvent<string, unknown>): Promise<void> {
    const payload = modelPayload(event.payload)
    // Two tables can share a singular (`news`/`new`): only this table's events belong here.
    if (payload === undefined || payload.table !== table) return
    const rules = this.#rulesFor(table)
    if (rules === undefined) return
    const subjectId = keyText(payload.key)
    if (subjectId === undefined) {
      this.#warnOnce(
        `key:${table}`,
        'activity-log: a model event was not recorded, its key is not a plain id',
        {
          table,
          hint: 'Keys must be integers, UUIDs or slugs.',
        },
      )
      return
    }
    const tenantId = event.tenantId
    const ambient = currentTenant()
    // A tenant model's event carries its tenant. One without (a global table) is shared data: in
    // a tenancy app it is not filed under whichever tenant the request happens to be in, or that
    // tenant's readers would see changes to rows of others (users of other teams). And an event
    // naming a tenant other than the one this code runs in is not ours to file.
    if (
      tenantId === undefined
        ? this.#tenancy(ambient)
        : ambient !== undefined && ambient !== tenantId
    ) {
      this.#warnOnce(`tenant:${table}`, NO_TENANT_WARNING, NO_TENANT_FIELDS(table))
      return
    }
    const causer = stamp(event.actor ?? contextActor())
    const requestId = currentRequestId()
    const chainKey = `${tenantId ?? '-'}|${table}|${subjectId}`
    await this.#serially(chainKey, () =>
      this.#guarded(table, () =>
        inTenant(tenantId, async () => {
          const previous =
            verb === 'created'
              ? undefined
              : await this.#options.store.previousSnapshot(table, subjectId)
          const built = buildChange(verb, payload, previous, rules)
          if (built === undefined) return
          await this.#options.store.insert({
            log: this.#options.settings.defaultLog,
            event: verb,
            subjectType: table,
            subjectId,
            causerType: causer?.type,
            causerId: causer?.id,
            requestId,
            description: undefined,
            properties: built.properties,
            snapshot: built.snapshot,
            loggedAt: this.#options.now(),
          })
          await this.#maybePrune(tenantId)
        }),
      ),
    )
  }

  /**
   * Write a custom entry in the current tenant. Unlike model events, a mistake here is the
   * caller's and is thrown (`activity_log_invalid_entry`), and so is a failed write.
   *
   * @example
   * await recorder.custom({ event: 'invoice.sent', subject: { type: 'invoices', id: 42 } })
   */
  async custom(input: CustomEntry): Promise<void> {
    const entry = this.#customEntry(input)
    await this.#options.store.insert(entry)
  }

  /**
   * Delete entries older than `days` (default: the configured retention) in `tenantId`, or every
   * entry the connection can see. Returns the number deleted; `0` days keeps everything.
   *
   * @example
   * await recorder.prune(undefined, 30)
   */
  async prune(
    tenantId: string | undefined,
    days: number = this.#options.settings.retentionDays,
  ): Promise<number> {
    if (days <= 0) return 0
    const before = this.#options.now() - days * 86_400_000
    return this.#options.store.prune(before, tenantId, this.#options.tenantColumn)
  }

  #customEntry(input: CustomEntry): NewEntry {
    if (typeof input.event !== 'string' || !EVENT_NAME.test(input.event))
      invalid('event must be a lowercase name such as "invoice.sent" (letters, digits, . _ -)')
    const log = input.log ?? this.#options.settings.defaultLog
    if (typeof log !== 'string' || !LOG_NAME.test(log))
      invalid('log must be a lowercase name such as "billing"')
    let subjectType: string | undefined
    let subjectId: string | undefined
    if (input.subject !== undefined) {
      subjectType = input.subject.type
      subjectId = keyText(input.subject.id)
      if (
        typeof subjectType !== 'string' ||
        !TABLE_NAME.test(subjectType) ||
        subjectId === undefined
      )
        invalid('subject must be a model instance or { type: table, id: key }')
    }
    let properties: Readonly<Record<string, unknown>> | undefined
    if (input.properties !== undefined) {
      if (
        typeof input.properties !== 'object' ||
        input.properties === null ||
        Array.isArray(input.properties)
      )
        invalid('properties must be an object')
      for (const key of Object.keys(input.properties))
        if (!isAttributeName(key))
          invalid('properties may only have identifier keys (letters, digits, _)')
      properties = input.properties
    }
    if (input.description !== undefined && typeof input.description !== 'string')
      invalid('description must be text')
    const causer = input.causer === null ? undefined : stamp(input.causer ?? contextActor())
    const redactor = this.#options.redactor
    return {
      log,
      event: input.event,
      subjectType,
      subjectId,
      causerType: causer?.type,
      causerId: causer?.id,
      requestId: currentRequestId(),
      description:
        input.description === undefined
          ? undefined
          : redactor.text(input.description, MAX_DESCRIPTION - 3),
      properties: bounded(properties === undefined ? {} : { custom: redactor.value(properties) }),
      snapshot: undefined,
      loggedAt: this.#options.now(),
    }
  }

  async #maybePrune(tenantId: string | undefined): Promise<void> {
    const { retentionDays, pruneEveryMinutes } = this.#options.settings
    if (retentionDays <= 0) return
    const key = tenantId ?? '-'
    const now = this.#options.now()
    const last = this.#pruned.get(key)
    if (last !== undefined && now - last < pruneEveryMinutes * 60_000) return
    this.#pruned.set(key, now)
    await this.prune(tenantId)
  }

  /** Run `work` after the previous work with the same key has finished. */
  async #serially(key: string, work: () => Promise<void>): Promise<void> {
    const previous = this.#chains.get(key) ?? Promise.resolve()
    const next = previous.then(work)
    this.#chains.set(key, next)
    try {
      await next
    } finally {
      if (this.#chains.get(key) === next) this.#chains.delete(key)
    }
  }

  async #guarded(table: string, work: () => Promise<void>): Promise<void> {
    try {
      await work()
    } catch (error) {
      if (isTenantRequired(error)) {
        this.#warnOnce(`tenant:${table}`, NO_TENANT_WARNING, NO_TENANT_FIELDS(table))
        return
      }
      const now = Date.now()
      if (now - this.#lastFailureLog < 60_000) return
      this.#lastFailureLog = now
      this.#options.logger.warn('activity-log: an entry could not be written', {
        table,
        error: error instanceof Error ? error.name : typeof error,
        ...(errorCode(error) === undefined ? {} : { code: errorCode(error) }),
        hint: 'Check that node strut migrate created activity_log; the change itself was saved.',
      })
    }
  }

  /** Is tenancy on? The app's config says so, or a tenant scope is active right now. */
  #tenancy(ambient: string | undefined): boolean {
    return this.#options.tenantColumn !== undefined || ambient !== undefined
  }

  /** The rules for a table, with its real columns read once from the schema snapshot. */
  #rulesFor(table: string): CaptureRules | undefined {
    const rules = this.#rules.get(table)
    if (rules === undefined || rules.columns !== undefined) return rules
    let columns: ReadonlySet<string>
    try {
      columns = new Set(rowModel(table).info().columns.keys())
    } catch (error) {
      this.#warnOnce(
        `schema:${table}`,
        'activity-log: a table in config/activity.ts is not in the schema',
        {
          table,
          error: error instanceof Error ? error.name : typeof error,
          hint: 'Run node strut migrate, or remove the table from models.',
        },
      )
      return undefined
    }
    const complete = { ...rules, columns }
    this.#rules.set(table, complete)
    return complete
  }

  #warnOnce(key: string, message: string, fields: Readonly<Record<string, unknown>>): void {
    if (this.#warned.has(key)) return
    this.#warned.add(key)
    this.#options.logger.warn(message, fields)
  }
}

function modelPayload(value: unknown): ModelPayload | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const payload = value as Record<string, unknown>
  const record = payload['record']
  if (typeof payload['table'] !== 'string' || typeof record !== 'object' || record === null)
    return undefined
  const changed = payload['changed']
  return {
    table: payload['table'],
    key: payload['key'],
    record: record as Readonly<Record<string, unknown>>,
    ...(Array.isArray(changed)
      ? { changed: changed.filter((c): c is string => typeof c === 'string') }
      : {}),
    ...(typeof payload['soft'] === 'boolean' ? { soft: payload['soft'] } : {}),
  }
}

/** The actor of the current request, as a stamp (id and type only). */
function contextActor(): ActorStamp | undefined {
  const actor = currentContext()?.actor
  if (actor === null || actor === undefined) return undefined
  return { id: actor.id, type: actor.type }
}

/** A causer the log can store, or `undefined` (an id or type that isn't plain is not kept). */
function stamp(
  actor: ActorStamp | undefined,
): { readonly type: string; readonly id: string } | undefined {
  if (actor === undefined) return undefined
  const id = keyText(actor.id)
  const type = String(actor.type)
  if (id === undefined || !CAUSER_TYPE.test(type)) return undefined
  return { type, id }
}

function currentRequestId(): string | undefined {
  const id = currentContext()?.requestId
  return id !== undefined && REQUEST_ID.test(id) ? id : undefined
}

function inTenant<T>(tenantId: string | undefined, work: () => Promise<T>): Promise<T> {
  return tenantId === undefined ? work() : runWithTenant(tenantId, work)
}

function errorCode(error: unknown): string | undefined {
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : undefined
}

function invalid(message: string): never {
  throw new ActivityLogError('activity_log_invalid_entry', message)
}
