/**
 * `config/activity.ts`: what the activity log records and how long it keeps it.
 *
 * The file is plain data (read from `.env` through `defineConfig`), so it can be cached with
 * `node strut config:cache`. Every key is checked here once, at boot: an unknown key or a value of
 * the wrong shape is an error that names the setting, because a typo in an audit trail's settings
 * (`exept: ['salary']`) would otherwise quietly store what the app meant to keep out.
 *
 * @module
 */
import { ActivityLogError } from './errors.ts'
import { isAttributeName, LOG_NAME, MODEL_NAME, modelNameFor, TABLE_NAME } from './names.ts'

/** The key `config/activity.ts` is read under. */
export const CONFIG_KEY = 'activity'

/** Where the read API is mounted by default. */
export const DEFAULT_PATH = '/api/activity'

/** The model events the log can record. */
export const MODEL_VERBS = ['created', 'updated', 'deleted', 'restored'] as const

/**
 * One model event the log can record.
 *
 * @example
 * const verb: ModelVerb = 'updated'
 */
export type ModelVerb = (typeof MODEL_VERBS)[number]

/**
 * What is recorded for one table.
 *
 * @example
 * const invoices: ModelSettings = { model: 'Invoice', only: ['status', 'total'], except: [], events: ['created', 'updated'] }
 */
export interface ModelSettings {
  /** The model class name, for policy lookups (default: the singular PascalCase of the table). */
  readonly model: string
  /** The only attributes ever stored (opt-in allow-list); `undefined` = every visible attribute. */
  readonly only: readonly string[] | undefined
  /** Attributes never stored. */
  readonly except: readonly string[]
  /** The events recorded (default: all four). */
  readonly events: readonly ModelVerb[]
}

/**
 * The resolved settings.
 *
 * @example
 * const settings = resolveSettings({ models: { invoices: {} } })
 */
export interface ActivitySettings {
  /** Record and serve anything at all (default `true`: installing the package switches it on). */
  readonly enabled: boolean
  /** Where the read API is mounted (default `/api/activity`). */
  readonly path: string
  /** Serve the read API (default `true`). Recording does not depend on it. */
  readonly routes: boolean
  /** The tables recorded, keyed by table name. */
  readonly models: Readonly<Record<string, ModelSettings>>
  /** More keys whose values are hidden (the framework's secret keys are always hidden). */
  readonly redact: readonly string[]
  /** Attributes never stored for any model (timestamps by default). */
  readonly ignore: readonly string[]
  /** Days entries are kept; `0` keeps them forever (default 365). */
  readonly retentionDays: number
  /** How often, at most, one tenant's old entries are pruned on write, in minutes (default 60). */
  readonly pruneEveryMinutes: number
  /** The log name of model events and of `activity()` without `log` (default `default`). */
  readonly defaultLog: string
}

const DEFAULTS = {
  enabled: true,
  path: DEFAULT_PATH,
  routes: true,
  redact: ['email', 'phone'],
  ignore: ['created_at', 'updated_at', 'deleted_at'],
  retentionDays: 365,
  pruneEveryMinutes: 60,
  defaultLog: 'default',
} as const

const TOP_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'path',
  'routes',
  'models',
  'redact',
  'ignore',
  'retentionDays',
  'pruneEveryMinutes',
  'defaultLog',
])
const MODEL_KEYS: ReadonlySet<string> = new Set(['model', 'only', 'except', 'events'])
const PATH = /^(?:\/[a-z0-9][a-z0-9._-]*)+$/

/**
 * Check `config/activity.ts` and fill in the defaults. `undefined` (no config file) gives the
 * defaults with no model recorded.
 *
 * @throws ActivityLogError `activity_log_invalid_config`, naming the setting, on anything wrong.
 * @example
 * resolveSettings({ models: { invoices: { only: ['status'] } } }).models['invoices']?.only // ['status']
 */
export function resolveSettings(raw: unknown): ActivitySettings {
  if (raw === undefined || raw === null) return { ...DEFAULTS, models: {} }
  const input = record(raw, 'config/activity.ts')
  for (const key of Object.keys(input)) {
    if (!TOP_KEYS.has(key)) fail(`config/activity.ts has an unknown setting "${safe(key)}"`)
  }
  return {
    enabled: bool(input['enabled'], 'enabled', DEFAULTS.enabled),
    path: path(input['path']),
    routes: bool(input['routes'], 'routes', DEFAULTS.routes),
    models: models(input['models']),
    redact: names(input['redact'], 'redact', DEFAULTS.redact, /^[A-Za-z0-9_.-]{1,64}$/),
    ignore: attributes(input['ignore'], 'ignore', DEFAULTS.ignore),
    retentionDays: integer(
      input['retentionDays'],
      'retentionDays',
      DEFAULTS.retentionDays,
      0,
      36_500,
    ),
    pruneEveryMinutes: integer(
      input['pruneEveryMinutes'],
      'pruneEveryMinutes',
      DEFAULTS.pruneEveryMinutes,
      1,
      10_080,
    ),
    defaultLog: logName(input['defaultLog']),
  }
}

function models(value: unknown): Readonly<Record<string, ModelSettings>> {
  if (value === undefined) return {}
  const input = record(value, 'models')
  const out: Record<string, ModelSettings> = {}
  for (const [table, options] of Object.entries(input)) {
    if (!TABLE_NAME.test(table))
      fail(`models has "${safe(table)}", which is not a table name (lowercase, digits, _)`)
    // Its own writes would be recorded, each one writing another: the table would never stop growing.
    if (table === 'activity_log') fail('models may not list activity_log itself')
    out[table] = model(table, options)
  }
  return Object.freeze(out)
}

function model(table: string, value: unknown): ModelSettings {
  const where = `models.${table}`
  const input = value === true ? {} : record(value, where)
  for (const key of Object.keys(input)) {
    if (!MODEL_KEYS.has(key)) fail(`${where} has an unknown setting "${safe(key)}"`)
  }
  const name = input['model'] ?? modelNameFor(table)
  if (typeof name !== 'string' || !MODEL_NAME.test(name))
    fail(`${where}.model must be a model class name in PascalCase, for example "Invoice"`)
  const only =
    input['only'] === undefined ? undefined : attributes(input['only'], `${where}.only`, [])
  if (only !== undefined && only.length === 0)
    fail(`${where}.only is empty, so nothing would be stored: list attributes, or remove only`)
  const events = input['events'] === undefined ? [...MODEL_VERBS] : verbs(input['events'], where)
  return Object.freeze({
    model: name,
    only,
    except: attributes(input['except'], `${where}.except`, []),
    events,
  })
}

function verbs(value: unknown, where: string): ModelVerb[] {
  if (!Array.isArray(value) || value.length === 0)
    fail(`${where}.events must be a non-empty list of ${MODEL_VERBS.join(', ')}`)
  const out: ModelVerb[] = []
  for (const item of value) {
    const verb = MODEL_VERBS.find((candidate) => candidate === item)
    if (verb === undefined) fail(`${where}.events may only hold ${MODEL_VERBS.join(', ')}`)
    if (!out.includes(verb)) out.push(verb)
  }
  return out
}

function attributes(value: unknown, where: string, fallback: readonly string[]): readonly string[] {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value)) fail(`${where} must be a list of attribute names`)
  for (const item of value) {
    if (typeof item !== 'string' || !isAttributeName(item))
      fail(`${where} holds a value that is not an attribute name`)
  }
  return [...new Set(value as string[])]
}

function names(
  value: unknown,
  where: string,
  fallback: readonly string[],
  pattern: RegExp,
): readonly string[] {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value)) fail(`${where} must be a list of key names`)
  for (const item of value) {
    if (typeof item !== 'string' || !pattern.test(item))
      fail(`${where} holds a value that is not a key name`)
  }
  return [...new Set(value as string[])]
}

function path(value: unknown): string {
  if (value === undefined) return DEFAULTS.path
  if (typeof value !== 'string' || !PATH.test(value) || value.includes('..'))
    fail('path must be an absolute URL path such as /api/activity (lowercase, no trailing slash)')
  return value
}

function logName(value: unknown): string {
  if (value === undefined) return DEFAULTS.defaultLog
  if (typeof value !== 'string' || !LOG_NAME.test(value))
    fail('defaultLog must be a lowercase name such as "default"')
  return value
}

function bool(value: unknown, where: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') fail(`${where} must be true or false`)
  return value
}

function integer(
  value: unknown,
  where: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    fail(`${where} must be a whole number from ${min} to ${max}`)
  return value
}

function record(value: unknown, where: string): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    fail(`${where} must be an object`)
  return value as Readonly<Record<string, unknown>>
}

/** A key from the config, safe to repeat in a message (it is the app's own text, but bounded). */
function safe(key: string): string {
  return key.replace(/[^\w.-]/g, '?').slice(0, 64)
}

function fail(message: string): never {
  throw new ActivityLogError('activity_log_invalid_config', message)
}
