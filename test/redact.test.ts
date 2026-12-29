/**
 * Redaction and change building, attack-style: secret keys at any depth, secrets pasted into text,
 * injected attribute names, size bounds, and old → new derivation from the previous snapshot.
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  bounded,
  buildChange,
  type CaptureRules,
  MAX_PROPERTIES,
  snapshotOf,
} from '../src/changes.ts'
import { createRedactor, ELIDED, REDACTED } from '../src/redact.ts'

const redactor = createRedactor({ extraKeys: ['email', 'salary'] })
const rules = (over: Partial<CaptureRules> = {}): CaptureRules => ({
  only: undefined,
  except: new Set(),
  ignore: new Set(['updated_at']),
  tenantColumn: 'team_id',
  redactor,
  ...over,
})

describe('redactor', () => {
  it('hides sensitive keys at any depth and keeps the rest', () => {
    expect(
      redactor.value({
        title: 'ok',
        password: 'x',
        nested: { apiKey: 'k', list: [{ refresh_token: 't', ok: 1 }], salary: 5 },
        when: new Date(Date.UTC(2026, 0, 1)),
        invalid: new Date(Number.NaN),
        big: 12n,
        inf: Number.POSITIVE_INFINITY,
        fn: () => 1,
      }),
    ).toEqual({
      title: 'ok',
      password: REDACTED,
      nested: { apiKey: REDACTED, list: [{ refresh_token: REDACTED, ok: 1 }], salary: REDACTED },
      when: '2026-01-01T00:00:00.000Z',
      invalid: null,
      big: '12',
      inf: 'Infinity',
      fn: ELIDED,
    })
  })

  it('drops injected key names instead of storing them', () => {
    const hostile = JSON.parse(
      '{"__proto__":{"polluted":true},"a b":1,"constructor":2,"ok":3}',
    ) as unknown
    const out = redactor.value(hostile) as Record<string, unknown>
    expect(out).toEqual({ ok: 3 })
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('finds secrets pasted into text, and leaves business words alone', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl' // trufflehog:ignore
    expect(redactor.text(`a ${jwt} b`)).toBe(`a ${REDACTED} b`)
    expect(redactor.text('sent Bearer abcdef0123456789 here')).toBe(`sent Bearer ${REDACTED} here`)
    expect(redactor.text('Authorization: Bearer abcdef0123456789')).not.toContain('abcdef')
    const dbUrl = 'postgres://app:pw-1234@db:5432/x' // trufflehog:ignore
    expect(redactor.text(dbUrl)).toBe(`postgres://app:${REDACTED}@db:5432/x`)
    expect(redactor.text('retry with password="p a s s" and user=bob')).toBe(
      `retry with password=${REDACTED} and user=bob`,
    )
    expect(redactor.text('Basic plan, Token ring, Bearer short')).toBe(
      'Basic plan, Token ring, Bearer short',
    )
  })

  it('takes the whole credential after a sensitive key, and known key shapes', () => {
    const basic = 'Authorization: Basic dXNlcjpwYXNzd29yZA==' // trufflehog:ignore
    expect(redactor.text(basic)).toBe(`Authorization: ${REDACTED}`)
    expect(redactor.text('password: correct horse battery staple\nnext line')).toBe(
      `password: ${REDACTED}\nnext line`,
    )
    expect(redactor.text('authorization=Basic dXNlcjpwYXNz; ok=1')).toBe(
      // trufflehog:ignore
      `authorization=${REDACTED}; ok=1`,
    )
    expect(redactor.text('password = correct horse battery\nnext')).toBe(
      `password = ${REDACTED}\nnext`,
    )
    expect(redactor.text('password=one two')).toBe(`password=${REDACTED} two`)
    const keys = [
      ['sk', 'live', 'a1B2c3D4e5F6g7H8'].join('_'),
      `AKIA${'Q'.repeat(16)}`,
      `ghp_${'a'.repeat(36)}`,
      `xoxb-${'1'.repeat(12)}-abc`,
    ]
    for (const key of keys) expect(redactor.text(`key ${key} end`)).toBe(`key ${REDACTED} end`)
    const pem = ['-----BEGIN PRIVATE KEY-----', 'MIIEvQIBADANBg', '-----END PRIVATE KEY-----'].join(
      '\n',
    )
    expect(redactor.text(`before\n${pem}\nafter`)).toBe(`before\n${REDACTED}\nafter`)
    expect(redactor.text('-----BEGIN RSA PRIVATE KEY-----\nMIIE cut')).toBe(REDACTED)
  })

  it('bounds strings, depth, items and the total budget', () => {
    const small = createRedactor({ maxString: 10, maxDepth: 2, maxItems: 2, maxChars: 25 })
    expect(small.text('x'.repeat(50))).toBe(`${'x'.repeat(10)}${ELIDED}`)
    expect(small.value({ a: { b: { c: 1 } } })).toEqual({ a: { b: ELIDED } })
    expect(small.value([1, 2, 3])).toEqual([1, 2, ELIDED])
    expect(small.value({ a: 1, b: 2, c: 3 })).toEqual({ a: 1, b: 2, _elided: ELIDED })
    expect(small.value(['aaaaaaaaaa', 'bbbbbbbbbb', 'c'])).toEqual([
      'aaaaaaaaaa',
      'bbbbbbbbbb',
      ELIDED,
    ])
    const tight = createRedactor({ maxChars: 4, maxItems: 10 })
    expect(tight.value(['abcdefghij', 'more'])).toEqual(['abcdefghij'.slice(0, 16), ELIDED])
  })

  it('never lets a sensitive value through, whatever the shape (property)', async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), fc.string({ minLength: 6 }), (noise, secret) => {
        fc.pre(!/[\\"]/.test(secret) && secret.trim() === secret && /^[\w-]+$/.test(secret))
        fc.pre(!JSON.stringify(noise).includes(secret))
        const out = JSON.stringify(
          redactor.value({ noise, deep: { password: secret, list: [{ token: secret }] } }),
        )
        return !out.includes(secret)
      }),
      { numRuns: 300 },
    )
  })

  it('stays linear on hostile text', () => {
    const start = performance.now()
    redactor.text('a=a='.repeat(20_000))
    redactor.text(`${'password'.repeat(5_000)}=`)
    expect(performance.now() - start).toBeLessThan(2_000)
  })
})

describe('changes', () => {
  it('snapshots loggable attributes only', () => {
    expect(
      snapshotOf(
        {
          id: 1,
          team_id: 't',
          tenant_id: 't',
          title: 'A',
          email: 'a@b.c',
          updated_at: 'x',
          'bad name': 1,
        },
        rules(),
      ),
    ).toEqual({ title: 'A', email: REDACTED })
    expect(snapshotOf({ title: 'A', status: 's' }, rules({ only: new Set(['status']) }))).toEqual({
      status: 's',
    })
    expect(snapshotOf({ title: 'A', status: 's' }, rules({ except: new Set(['title']) }))).toEqual({
      status: 's',
    })
  })

  it('stores real columns only, never loaded relations or counts', () => {
    const columns = new Set(['id', 'title', 'customer_id'])
    expect(
      snapshotOf(
        { title: 'A', customer_id: 3, customer: { credit_limit: 9 }, lines_count: 4 },
        rules({ columns }),
      ),
    ).toEqual({ title: 'A', customer_id: 3 })
  })

  it('elides a snapshot that is too large, keeping names', () => {
    const huge = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`f${i}`, 'x'.repeat(900)]),
    )
    const snapshot = snapshotOf(huge, rules())
    expect(Object.values(snapshot).every((v) => v === ELIDED)).toBe(true)
    expect(Object.keys(snapshot)).toHaveLength(40)
  })

  it('builds created, updated (with and without a previous snapshot), deleted and restored', () => {
    const record = { id: 1, title: 'B', status: 'sent' }
    expect(buildChange('created', { record }, undefined, rules())?.properties).toEqual({
      changes: { title: { new: 'B' }, status: { new: 'sent' } },
    })
    expect(
      buildChange(
        'updated',
        { record, changed: ['status', 'updated_at'] },
        { status: 'draft', title: 'B' },
        rules(),
      )?.properties,
    ).toEqual({ changes: { status: { old: 'draft', new: 'sent' } } })
    expect(
      buildChange('updated', { record, changed: ['status'] }, { title: 'B' }, rules())?.properties,
    ).toEqual({ changes: { status: { new: 'sent' } } })
    expect(
      buildChange('updated', { record, changed: ['status'] }, undefined, rules())?.properties,
    ).toEqual({
      changes: { status: { new: 'sent' } },
      old_known: false,
    })
    expect(
      buildChange('updated', { record, changed: ['updated_at', 'password'] }, undefined, rules()),
    ).toBeUndefined()
    expect(buildChange('updated', { record }, undefined, rules())).toBeUndefined()
    expect(buildChange('deleted', { record, soft: true }, undefined, rules())?.properties).toEqual({
      changes: { title: { old: 'B' }, status: { old: 'sent' } },
      soft: true,
    })
    expect(buildChange('deleted', { record }, undefined, rules())?.properties.soft).toBe(false)
    expect(buildChange('restored', { record }, undefined, rules())?.properties).toEqual({
      changes: {},
    })
  })

  it('bounds properties, keeping attribute names', () => {
    const big = 'y'.repeat(MAX_PROPERTIES)
    expect(bounded({ changes: { a: { old: big, new: big }, b: { new: 1 } } })).toEqual({
      changes: { a: { old: ELIDED, new: ELIDED }, b: { new: ELIDED } },
      truncated: true,
    })
    expect(bounded({ custom: { text: big } })).toEqual({
      changes: {},
      custom: ELIDED,
      truncated: true,
    })
  })
})
