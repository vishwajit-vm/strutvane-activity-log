/**
 * The activity log's error codes and its error class.
 *
 * Every problem the activity log answers with (RFC 9457, RFC-0003) carries a stable, lowercase
 * `snake_case` `code` and a hint that says how to fix it, so a client never has to parse an
 * English message. Messages are fixed strings or built from our own validated values: they never
 * echo raw request input, SQL or stack traces.
 *
 * @module
 */

/**
 * The stable problem codes.
 *
 * @example
 * const code: ActivityLogErrorCode = 'activity_log_invalid_query'
 */
export type ActivityLogErrorCode =
  | 'activity_log_invalid_config'
  | 'activity_log_invalid_query'
  | 'activity_log_invalid_entry'
  | 'activity_log_not_installed'
  | 'activity_log_unauthenticated'
  | 'activity_log_forbidden'
  | 'activity_log_tenant_required'
  | 'activity_log_not_found'
  | 'activity_log_unavailable'

/** One catalog entry: the HTTP status, the title and how to fix it. */
export interface ActivityLogProblem {
  readonly status: number
  readonly title: string
  readonly hint: string
}

/**
 * The catalog: the HTTP status, title and fix for each code.
 *
 * @example
 * PROBLEMS.activity_log_not_found.status // 404
 */
export const PROBLEMS: Readonly<Record<ActivityLogErrorCode, ActivityLogProblem>> = Object.freeze({
  activity_log_invalid_config: {
    status: 500,
    title: 'The activity log is misconfigured',
    hint: 'Fix the setting named in the message in config/activity.ts.',
  },
  activity_log_invalid_query: {
    status: 400,
    title: 'Invalid query parameter',
    hint: 'Use only the documented parameters (subject_type, subject_id, causer_id, event, log, since, until, cursor, limit), with the documented values.',
  },
  activity_log_invalid_entry: {
    status: 500,
    title: 'Invalid activity entry',
    hint: 'Fix the activity() call named in the message: event and log names are lowercase words, property names are identifiers.',
  },
  activity_log_not_installed: {
    status: 500,
    title: 'The activity log is not installed',
    hint: 'List ActivityLogServiceProvider in bootstrap/providers.ts (node strut install:activity-log does it).',
  },
  activity_log_unauthenticated: {
    status: 401,
    title: 'Sign in to see the activity log',
    hint: 'Send the request as a signed-in user.',
  },
  activity_log_forbidden: {
    status: 403,
    title: 'Not allowed to see the activity feed',
    hint: 'Grant viewAny in app/policies/activity-log.policy.ts to the people who may read the feed.',
  },
  activity_log_tenant_required: {
    status: 403,
    title: 'The activity log is read per team',
    hint: 'Send the request as a member of a team (tenant): entries are kept per tenant.',
  },
  activity_log_not_found: {
    status: 404,
    title: 'Not found',
    hint: 'The record does not exist, or you may not view it.',
  },
  activity_log_unavailable: {
    status: 503,
    title: 'Activity data is not available',
    hint: 'Run node strut migrate to create the activity_log table; the app log (module activity-log) has the details.',
  },
})

/**
 * An error the activity log raises on purpose: a code, a fixed message and a hint.
 *
 * @example
 * throw new ActivityLogError('activity_log_invalid_query', 'limit must be 1 to 100')
 */
export class ActivityLogError extends Error {
  /** The stable, lowercase code. */
  readonly code: ActivityLogErrorCode
  /** How to fix it. */
  readonly hint: string
  /** The HTTP status this error answers with. */
  readonly status: number

  constructor(code: ActivityLogErrorCode, message?: string, hint?: string) {
    const known = PROBLEMS[code]
    super(message ?? known.title)
    this.name = 'ActivityLogError'
    this.code = code
    this.hint = hint ?? known.hint
    this.status = known.status
  }
}

/**
 * Is `value` an {@link ActivityLogError}?
 *
 * @example
 * if (isActivityLogError(error)) return problemFrom(error)
 */
export function isActivityLogError(value: unknown): value is ActivityLogError {
  return value instanceof ActivityLogError
}

/**
 * Did the ORM refuse a statement because no tenant is active? Checked by name and code: the
 * framework has two `TenantRequiredError` classes on 0.4.2 (the v1 repository's, exported from the
 * package root, and the ORM's, which is the one thrown here), so `instanceof` can't be used
 * (RFC §9 gap 7).
 *
 * @example
 * if (isTenantRequired(error)) return problem('activity_log_tenant_required')
 */
export function isTenantRequired(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return error.name === 'TenantRequiredError' || code === 'tenant_required'
}
