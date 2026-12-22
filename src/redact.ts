/**
 * Redaction for everything the activity log stores: attribute values, JSON columns, custom
 * properties and the snapshot an entry keeps.
 *
 * **Why at record time?** The log is permanent by design and readable by auditors, so a value is
 * redacted before it is written, never only on the way out. Hidden columns never get here (the
 * model's `toJSON()` drops them before the event is built); this module handles what remains:
 *
 * - **Keys** that look sensitive (the framework's `sensitiveKeyMatcher` over
 *   `DEFAULT_SENSITIVE_KEYS`, plus the app's `redact` list) keep their place and lose their value:
 *   `[REDACTED]`, at any depth.
 * - **Attribute names** that are not identifiers (`isAttributeName`), or that are `__proto__`,
 *   `constructor` or `prototype`, are dropped at any depth: they could break or pollute a reader.
 * - **Strings** are scanned for secrets pasted into free text: JSON Web Tokens, `Bearer`
 *   credentials, credentials in URLs (`scheme://user:pass@host`) and sensitive `key=value` /
 *   `"key":"value"` pairs. Unlike the inspector's redactor, `Basic …` and `Token …` are *not*
 *   matched: this log stores business data, where "Basic plan" is a product name, not a header.
 * - **Shape** is bounded: depth, items per array or object, characters per string, and a total
 *   character budget per value; what falls outside becomes a marker, never silently dropped.
 *
 * The free-text patterns follow `@strutvane/inspector`'s (the framework's own `redactString` is
 * not exported from `/core` yet, RFC §9 gap 5). Copied, not imported: add-ons never import each
 * other.
 *
 * @module
 */
import { DEFAULT_SENSITIVE_KEYS, REDACTED, sensitiveKeyMatcher } from '@strutvane/framework/core'
import { isAttributeName } from './names.ts'

export { REDACTED }

/** What replaces content cut for depth or size. */
export const ELIDED = '[…]'

/**
 * Redaction options.
 *
 * @example
 * const options: RedactOptions = { extraKeys: ['email', 'phone'] }
 */
export interface RedactOptions {
  /** More key fragments to redact (matched like the framework's: case and separators ignored). */
  readonly extraKeys?: readonly string[]
  /** Longest string kept, in characters. Default 1,000. */
  readonly maxString?: number
  /** Deepest nesting kept inside one value. Default 4. */
  readonly maxDepth?: number
  /** Items kept per array or object. Default 50. */
  readonly maxItems?: number
  /** Total characters of string content kept per value. Default 8,000. */
  readonly maxChars?: number
}

/**
 * A configured redactor.
 *
 * @example
 * const redactor = createRedactor({ extraKeys: ['email'] })
 * redactor.value({ email: 'a@b.c', id: 1 }) // { email: '[REDACTED]', id: 1 }
 */
export interface Redactor {
  /** Redact and bound any JSON-like value. */
  value(data: unknown): unknown
  /** Redact and bound free text. */
  text(text: string, max?: number): string
  /** Is this key sensitive (its value is never stored)? */
  sensitive(key: string): boolean
}

/** A JWT: three base64url parts, the first two starting with `{"` encoded (`eyJ`). */
const JWT = /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g
/** A bearer credential of at least 8 characters (shorter is a word, not a token). */
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:@/]+):([^\s@/]+)@/gi
/** A PEM private key block (to its END line, or to the end of the scanned text). */
const PEM =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g
/**
 * Well-known API key shapes: Stripe-style `sk_live_…`, AWS access key ids, GitHub and Slack tokens.
 */
const PROVIDER_KEYS =
  /\b(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,})/g
/** Authorization schemes whose credential is the word after them. */
const SCHEME = /^(?:Basic|Bearer|Digest|Token|Negotiate|NTLM)$/i
/** The credential after a scheme word, matched where the word ended (sticky: no copying). */
const CREDENTIAL = /\s+[^\s,;&)}\]]+/y
/**
 * The key half of a `key=value` / `key: value` / `"key":"value"` pair. The lookbehind lets a key
 * start only at a word boundary, so long runs of letters are scanned once; the value is read
 * separately ({@link PAIR_VALUE}) and only after a sensitive key, so `a=a=a=…` costs one pass.
 */
const PAIR_KEY = /(?<![\w.-])(["']?)([A-Za-z_][\w.-]*)\1(\s*[:=]\s*)/g
/** A pair's value, matched right where its key ended (sticky). */
const PAIR_VALUE = /"[^"]*"|'[^']*'|[^\s,;&)}\]]+/y

/**
 * Create a redactor (see the module docs).
 *
 * @example
 * createRedactor().text('note: password=hunter2') // 'note: password=[REDACTED]'
 */
export function createRedactor(options: RedactOptions = {}): Redactor {
  const isSensitive = sensitiveKeyMatcher([...DEFAULT_SENSITIVE_KEYS, ...(options.extraKeys ?? [])])
  const maxString = positive(options.maxString, 1_000)
  const maxDepth = positive(options.maxDepth, 4)
  const maxItems = positive(options.maxItems, 50)
  const maxChars = positive(options.maxChars, 8_000)

  const text = (input: string, max: number = maxString): string => {
    // Redact before cutting (a cut could split a secret and hide it from the patterns), but scan
    // a bounded prefix so a megabyte string can't cost a megabyte of regex work.
    const head = input.length > max * 2 + 256 ? input.slice(0, max * 2 + 256) : input
    const redacted = redactPairs(
      head
        .replace(PEM, REDACTED)
        .replace(PROVIDER_KEYS, REDACTED)
        .replace(JWT, REDACTED)
        .replace(BEARER, (_m, scheme: string) => `${scheme} ${REDACTED}`)
        .replace(
          URL_CREDENTIALS,
          (_m, scheme: string, user: string) => `${scheme}${user}:${REDACTED}@`,
        ),
      isSensitive,
    )
    if (redacted.length <= max && head.length === input.length) return redacted
    return `${redacted.slice(0, max)}${ELIDED}`
  }

  const value = (data: unknown): unknown => {
    let budget = maxChars
    const walk = (node: unknown, depth: number): unknown => {
      if (node === null || typeof node === 'boolean') return node
      if (typeof node === 'number') return Number.isFinite(node) ? node : String(node)
      if (typeof node === 'bigint') return node.toString()
      if (typeof node === 'string') {
        if (budget <= 0) return ELIDED
        const out = text(node, Math.min(maxString, Math.max(budget, 16)))
        budget -= out.length
        return out
      }
      if (node instanceof Date) return Number.isNaN(node.getTime()) ? null : node.toISOString()
      if (typeof node !== 'object') return ELIDED
      if (depth >= maxDepth) return ELIDED
      if (Array.isArray(node)) {
        const items: unknown[] = node.slice(0, maxItems).map((item) => walk(item, depth + 1))
        if (node.length > maxItems) items.push(ELIDED)
        return items
      }
      const entries: [string, unknown][] = []
      let kept = 0
      for (const key of Object.keys(node)) {
        if (!isAttributeName(key)) continue
        if (kept >= maxItems) {
          entries.push(['_elided', ELIDED])
          break
        }
        kept += 1
        budget -= key.length
        const child = (node as Record<string, unknown>)[key]
        entries.push([key, isSensitive(key) ? REDACTED : walk(child, depth + 1)])
      }
      // fromEntries defines own properties, so no key can reach a prototype.
      return Object.fromEntries(entries)
    }
    return walk(data, 0)
  }

  return { value, text, sensitive: isSensitive }
}

/**
 * Redact the values of `key=value`-style pairs whose key is sensitive. After a pair whose key
 * isn't, the scan goes on inside its value.
 *
 * How much of a sensitive pair's value goes: a quoted value whole; after `key:` (a header or
 * `password: correct horse battery staple`) or a spaced `key = value` the rest of the line;
 * after a tight `key=` one word, plus the
 * credential after it when that word is an authorization scheme (`Authorization=Basic dXNl…`).
 */
function redactPairs(input: string, isSensitive: (key: string) => boolean): string {
  const keys = new RegExp(PAIR_KEY.source, 'g')
  const values = new RegExp(PAIR_VALUE.source, 'y')
  let out = ''
  let copied = 0
  for (let match = keys.exec(input); match !== null; match = keys.exec(input)) {
    const keyEnd = match.index + match[0].length
    if (!isSensitive(match[2] ?? '')) continue
    values.lastIndex = keyEnd
    const value = values.exec(input)
    if (value === null) continue
    let end = keyEnd + value[0].length
    const quoted = value[0].startsWith('"') || value[0].startsWith("'")
    const separator = match[3] ?? ''
    if (!quoted && (separator.includes(':') || /\s/.test(separator))) {
      const newline = input.indexOf('\n', keyEnd)
      end = newline === -1 ? input.length : newline
    } else if (!quoted && SCHEME.test(value[0])) {
      const credential = new RegExp(CREDENTIAL.source, 'y')
      credential.lastIndex = end
      const found = credential.exec(input)
      if (found !== null) end += found[0].length
    }
    out += `${input.slice(copied, keyEnd)}${REDACTED}`
    copied = end
    keys.lastIndex = copied
  }
  return out + input.slice(copied)
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback
}
