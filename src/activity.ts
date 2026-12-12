/**
 * `activity()`: log something that is not a model change ("invoice sent", "export finished").
 *
 * It writes one entry in the current tenant, with the current request's actor as the causer and
 * its request id, through the same redaction as model events. Because it runs in the caller's
 * flow, inside a `transaction(…)` the entry is written in that transaction too (and rolled back
 * with it), which model-event entries can't be (RFC §3).
 *
 * Unlike model events, mistakes here are the caller's own and are thrown:
 * - `activity_log_invalid_entry`: a bad event, log, subject or property name;
 * - `activity_log_not_installed`: the provider is not listed in `bootstrap/providers.ts`.
 * When the log is switched off (`ACTIVITY_LOG_ENABLED=false`) it writes nothing and returns
 * `false`.
 *
 * @module
 */
import { app } from '@strutvane/framework'
import type { ActorStamp } from '@strutvane/framework/contracts'
import { ActivityLogError } from './errors.ts'
import type { ActivitySubject } from './recorder.ts'
import { ActivityRecorderToken } from './tokens.ts'

/**
 * Options for {@link activity}.
 *
 * @example
 * const options: ActivityOptions = { subject: invoice, properties: { channel: 'email' } }
 */
export interface ActivityOptions {
  /** What it is about: a model instance, or `{ type: table, id }`. */
  readonly subject?: ActivitySubject | object
  /** Extra data (redacted like model attributes). Keys must be identifiers. */
  readonly properties?: Readonly<Record<string, unknown>>
  /** A short sentence (≤ 255 characters, redacted). */
  readonly description?: string
  /** The log to file it under (default `defaultLog`, usually `default`). */
  readonly log?: string
  /** Who did it: default the current request's actor; `null` for nobody (a system task). */
  readonly causer?: ActorStamp | null
}

/** The provider marks a disabled log by not binding the recorder, and by this flag. */
const disabledApps = new WeakSet<object>()

/**
 * Mark an app's activity log as switched off (the provider calls this), so `activity()` returns
 * `false` there instead of saying the package isn't installed.
 *
 * @example
 * markDisabled(app.container)
 */
export function markDisabled(container: object): void {
  disabledApps.add(container)
}

/**
 * Write a custom entry (see the module docs). Resolves `true` when written, `false` when the log
 * is switched off.
 *
 * @example
 * await activity('invoice.sent', { subject: invoice, properties: { to: 'billing@acme.test' } })
 */
export async function activity(event: string, options: ActivityOptions = {}): Promise<boolean> {
  const container = app().container
  if (!container.has(ActivityRecorderToken)) {
    if (disabledApps.has(container)) return false
    throw new ActivityLogError('activity_log_not_installed')
  }
  await container.make(ActivityRecorderToken).custom({
    event,
    subject: options.subject === undefined ? undefined : subjectOf(options.subject),
    properties: options.properties,
    description: options.description,
    log: options.log,
    causer: options.causer,
  })
  return true
}

/**
 * The subject for a model instance (`{ type: its table, id }`) or a `{ type, id }` object.
 *
 * @example
 * subjectOf(invoice) // { type: 'invoices', id: 42 }
 */
export function subjectOf(subject: ActivitySubject | object): ActivitySubject {
  const table = (subject.constructor as { readonly table?: unknown } | undefined)?.table
  const candidate = subject as { readonly type?: unknown; readonly id?: unknown }
  const type = typeof table === 'string' && table !== '' ? table : candidate.type
  const id = candidate.id
  if (typeof type !== 'string' || (typeof id !== 'string' && typeof id !== 'number'))
    throw new ActivityLogError(
      'activity_log_invalid_entry',
      'subject must be a model instance or { type: table, id: key }',
    )
  return { type, id }
}
