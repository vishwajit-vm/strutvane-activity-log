/**
 * The strict query-string parsers for the two endpoints.
 *
 * Every parameter has one documented shape, and anything else is a `400
 * activity_log_invalid_query`: an unknown parameter, the same parameter twice, a malformed cursor,
 * a `limit` outside 1–100, a date that doesn't parse, a name that doesn't match its pattern. A
 * typo must never silently widen a query (`subjet_type=…` reading the whole feed). Values reach
 * SQL only as bound parameters, through the ORM.
 *
 * @module
 */
import { ActivityLogError } from '../errors.ts'
import { EVENT_NAME, KEY_TEXT, LOG_NAME, TABLE_NAME } from '../names.ts'
import { DEFAULT_LIMIT, type EntryFilters, MAX_LIMIT } from '../store.ts'

/** An entry id as a cursor (a positive integer). */
const CURSOR = /^[1-9][0-9]{0,15}$/

/**
 * A parsed feed or history query.
 *
 * @example
 * const query: ParsedQuery = { filters: {}, cursor: undefined, limit: 25 }
 */
export interface ParsedQuery {
  readonly filters: EntryFilters
  readonly cursor: string | undefined
  readonly limit: number
}

const FEED_PARAMS = [
  'subject_type',
  'subject_id',
  'causer_id',
  'event',
  'log',
  'since',
  'until',
  'cursor',
  'limit',
] as const
const HISTORY_PARAMS = ['event', 'cursor', 'limit'] as const

/**
 * Parse the feed's query string.
 *
 * @throws ActivityLogError `activity_log_invalid_query`
 * @example
 * parseFeedQuery(new URLSearchParams('subject_type=invoices&limit=10'))
 */
export function parseFeedQuery(params: URLSearchParams): ParsedQuery {
  const values = single(params, FEED_PARAMS)
  const since = time(values.get('since'), 'since')
  const until = time(values.get('until'), 'until')
  if (since !== undefined && until !== undefined && since >= until)
    invalid('since must be before until')
  const filters: EntryFilters = {
    ...matched(values, 'subject_type', TABLE_NAME, 'subjectType'),
    ...matched(values, 'subject_id', KEY_TEXT, 'subjectId'),
    ...matched(values, 'causer_id', KEY_TEXT, 'causerId'),
    ...matched(values, 'event', EVENT_NAME, 'event'),
    ...matched(values, 'log', LOG_NAME, 'log'),
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
  }
  if (filters.subjectId !== undefined && filters.subjectType === undefined)
    invalid('subject_id needs subject_type')
  return { filters, cursor: cursor(values.get('cursor')), limit: limit(values.get('limit')) }
}

/**
 * Parse a record history's query string (`event`, `cursor`, `limit`).
 *
 * @throws ActivityLogError `activity_log_invalid_query`
 * @example
 * parseHistoryQuery(new URLSearchParams('event=updated'))
 */
export function parseHistoryQuery(params: URLSearchParams): ParsedQuery {
  const values = single(params, HISTORY_PARAMS)
  return {
    filters: matched(values, 'event', EVENT_NAME, 'event'),
    cursor: cursor(values.get('cursor')),
    limit: limit(values.get('limit')),
  }
}

function single(params: URLSearchParams, allowed: readonly string[]): Map<string, string> {
  const values = new Map<string, string>()
  for (const [name, value] of params) {
    if (!allowed.includes(name)) invalid(`unknown parameter (allowed: ${allowed.join(', ')})`)
    if (values.has(name)) invalid(`${name} may be given once`)
    values.set(name, value)
  }
  return values
}

function matched<K extends keyof EntryFilters>(
  values: ReadonlyMap<string, string>,
  name: string,
  pattern: RegExp,
  key: K,
): Partial<EntryFilters> {
  const value = values.get(name)
  if (value === undefined) return {}
  if (!pattern.test(value)) invalid(`${name} has an invalid value`)
  return { [key]: value }
}

function cursor(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (!CURSOR.test(value)) invalid('cursor must be the next_cursor of a previous page')
  return value
}

function limit(value: string | undefined): number {
  if (value === undefined) return DEFAULT_LIMIT
  if (!/^[0-9]{1,3}$/.test(value)) invalid(`limit must be a whole number from 1 to ${MAX_LIMIT}`)
  const n = Number(value)
  if (n < 1 || n > MAX_LIMIT) invalid(`limit must be a whole number from 1 to ${MAX_LIMIT}`)
  return n
}

/** An ISO 8601 date-time (or date), or epoch milliseconds. */
function time(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  if (/^[0-9]{1,15}$/.test(value)) return Number(value)
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(
      value,
    )
  )
    invalid(`${name} must be an ISO 8601 date-time or epoch milliseconds`)
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) invalid(`${name} must be an ISO 8601 date-time or epoch milliseconds`)
  return ms
}

function invalid(message: string): never {
  throw new ActivityLogError('activity_log_invalid_query', message)
}
