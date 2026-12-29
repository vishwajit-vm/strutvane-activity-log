/**
 * The strict query parsers, with fuzzing: anything outside the documented shapes is a 400, and
 * no accepted value can carry characters that don't belong in its pattern.
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isActivityLogError } from '../src/errors.ts'
import { parseFeedQuery, parseHistoryQuery } from '../src/http/query.ts'

const q = (text: string): URLSearchParams => new URLSearchParams(text)

describe('parseFeedQuery', () => {
  it('parses every documented filter', () => {
    expect(
      parseFeedQuery(
        q(
          'subject_type=invoices&subject_id=42&causer_id=u-7&event=invoice.sent&log=billing&since=1000&until=2026-12-13T00:00:00Z&cursor=99&limit=10',
        ),
      ),
    ).toEqual({
      filters: {
        subjectType: 'invoices',
        subjectId: '42',
        causerId: 'u-7',
        event: 'invoice.sent',
        log: 'billing',
        since: 1000,
        until: Date.parse('2026-12-13T00:00:00Z'),
      },
      cursor: '99',
      limit: 10,
    })
    expect(parseFeedQuery(q(''))).toEqual({ filters: {}, cursor: undefined, limit: 25 })
    expect(parseFeedQuery(q('since=2026-12-01')).filters.since).toBe(Date.parse('2026-12-01'))
  })

  it.each([
    'nope=1',
    'limit=0',
    'limit=101',
    'limit=1e2',
    'cursor=0',
    'cursor=-1',
    'cursor=1.5',
    'subject_type=Invoices',
    'subject_id=1',
    'subject_type=a&subject_type=b',
    'since=2026-13-45',
    'since=2026-02-30T25:00:00Z',
    'since=tomorrow',
    'since=10&until=5',
    'event=has space',
    'causer_id=',
    'log=-x',
  ])('refuses %s', (text) => {
    expect(() => parseFeedQuery(q(text))).toThrow()
    try {
      parseFeedQuery(q(text))
    } catch (error) {
      expect(isActivityLogError(error) && error.code).toBe('activity_log_invalid_query')
    }
  })

  it('only ever accepts safe values (fuzzed)', async () => {
    const names = [
      'subject_type',
      'subject_id',
      'causer_id',
      'event',
      'log',
      'since',
      'until',
      'cursor',
      'limit',
    ]
    await fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom(...names, 'x'), fc.string()), { maxLength: 6 }),
        (pairs) => {
          const params = new URLSearchParams()
          for (const [name, value] of pairs) params.append(name, value)
          try {
            const parsed = parseFeedQuery(params)
            for (const value of Object.values(parsed.filters))
              if (typeof value === 'string' && !/^[A-Za-z0-9_.:@-]+$/.test(value)) return false
            return parsed.limit >= 1 && parsed.limit <= 100
          } catch (error) {
            return isActivityLogError(error) && error.code === 'activity_log_invalid_query'
          }
        },
      ),
      { numRuns: 500 },
    )
  })
})

describe('parseHistoryQuery', () => {
  it('accepts event, cursor and limit only', () => {
    expect(parseHistoryQuery(q('event=updated&cursor=5&limit=3'))).toEqual({
      filters: { event: 'updated' },
      cursor: '5',
      limit: 3,
    })
    expect(() => parseHistoryQuery(q('subject_type=posts'))).toThrow()
  })
})
