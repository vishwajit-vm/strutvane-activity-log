/**
 * The name rules every identifier the activity log stores or accepts must follow: tables,
 * attribute names, event and log names, subject ids, causer ids.
 *
 * **Why so strict?** These names end up as JSON keys a reader iterates, as query filters, and in
 * policy lookups by model name. A name like `__proto__` could pollute a reader's prototype, a name
 * with quotes or slashes has no business being a column, and a model name that isn't plain
 * PascalCase must never reach the framework's policy discovery. Anything else is refused (or, for
 * attribute names in recorded data, dropped), never escaped.
 *
 * @module
 */

/** A table name, as `config/activity.ts` lists it (`invoices`, `order_lines`). */
export const TABLE_NAME: RegExp = /^[a-z][a-z0-9_]{0,62}$/

/** An attribute (column or JSON key) name kept in an entry. */
export const ATTRIBUTE_NAME: RegExp = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/** An event name: `updated`, `invoice.sent`, `export-finished`. */
export const EVENT_NAME: RegExp = /^[a-z][a-z0-9_.-]{0,63}$/

/** A log name (`default`, `billing`). */
export const LOG_NAME: RegExp = /^[a-z][a-z0-9_-]{0,63}$/

/** A model class name: PascalCase, the shape the framework's policy discovery accepts. */
export const MODEL_NAME: RegExp = /^[A-Z][A-Za-z0-9]{0,99}$/

/** A subject or causer key as text: ids, UUIDs, slugs. */
export const KEY_TEXT: RegExp = /^[A-Za-z0-9_.:@-]{1,128}$/

/** Names that are refused even though they match {@link ATTRIBUTE_NAME}. */
export const REFUSED_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Is `name` an attribute name the log keeps?
 *
 * @example
 * isAttributeName('total') // true
 * isAttributeName('__proto__') // false
 */
export function isAttributeName(name: string): boolean {
  return ATTRIBUTE_NAME.test(name) && !REFUSED_NAMES.has(name)
}

/**
 * The model class name for a table, the way the framework names models: singular, PascalCase
 * (`invoices` → `Invoice`, `order_lines` → `OrderLine`, `categories` → `Category`).
 *
 * Only the last word is singularized, with the common English rules; an app whose model is named
 * differently sets `models.<table>.model` in `config/activity.ts`.
 *
 * @example
 * modelNameFor('order_lines') // 'OrderLine'
 */
export function modelNameFor(table: string): string {
  const words = table.split('_').filter((word) => word !== '')
  const last = words.pop() ?? table
  return [...words, singular(last)]
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join('')
}

function singular(word: string): string {
  if (/ies$/.test(word) && word.length > 3) return `${word.slice(0, -3)}y`
  if (/(ss|us|is)$/.test(word)) return word
  if (/(ches|shes|xes|zes|sses)$/.test(word)) return word.slice(0, -2)
  if (/s$/.test(word) && word.length > 1) return word.slice(0, -1)
  return word
}

/**
 * A key (`42`, a UUID, a slug) as the text the log stores, or `undefined` when it isn't one.
 *
 * @example
 * keyText(42) // '42'
 * keyText({}) // undefined
 */
export function keyText(key: unknown): string | undefined {
  if (typeof key === 'number' && Number.isSafeInteger(key)) return String(key)
  if (typeof key === 'bigint') return key.toString()
  if (typeof key === 'string' && KEY_TEXT.test(key)) return key
  return undefined
}
