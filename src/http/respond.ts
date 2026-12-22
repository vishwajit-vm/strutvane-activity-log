/**
 * Response helpers: every answer is `no-store` (an audit trail is never cached by a browser or a
 * proxy) with defensive headers, and problems follow RFC 9457 with the activity log's stable codes.
 *
 * @module
 */
import { type ActivityLogError, type ActivityLogErrorCode, PROBLEMS } from '../errors.ts'

/** Headers on every answer. */
export const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
})

/**
 * A JSON answer (`application/problem+json` for errors).
 *
 * @example
 * json(200, { data: [] })
 */
export function json(status: number, value: unknown): Response {
  const type = status >= 400 ? 'application/problem+json' : 'application/json; charset=utf-8'
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...BASE_HEADERS, 'content-type': type },
  })
}

/**
 * An RFC 9457 problem for a code (fixed title and hint; `detail` only from our own messages).
 *
 * @example
 * problem('activity_log_not_found')
 */
export function problem(code: ActivityLogErrorCode, detail?: string): Response {
  const known = PROBLEMS[code]
  return json(known.status, {
    type: 'about:blank',
    title: known.title,
    status: known.status,
    code,
    ...(detail === undefined ? {} : { detail }),
    hint: known.hint,
  })
}

/**
 * The problem for a thrown {@link ActivityLogError} (its own message and hint).
 *
 * @example
 * problemFrom(new ActivityLogError('activity_log_invalid_query', 'limit must be 1 to 100'))
 */
export function problemFrom(error: ActivityLogError): Response {
  return json(error.status, {
    type: 'about:blank',
    title: PROBLEMS[error.code].title,
    status: error.status,
    code: error.code,
    detail: error.message,
    hint: error.hint,
  })
}
