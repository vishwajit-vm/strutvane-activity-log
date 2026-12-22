/**
 * Type-level tests: misuse of the public API fails to compile.
 */
import { describe, expectTypeOf, it } from 'vitest'
import type { ActivityOptions } from '../src/activity.ts'
import type { EntryProperties } from '../src/changes.ts'
import { ActivityLogError, type ActivityLogErrorCode } from '../src/errors.ts'
import type { ModelVerb } from '../src/settings.ts'
import type { NewEntry } from '../src/store.ts'

describe('public types', () => {
  it('verbs and codes are closed unions', () => {
    expectTypeOf<ModelVerb>().toEqualTypeOf<'created' | 'updated' | 'deleted' | 'restored'>()
    // @ts-expect-error: not an error code
    const bad = new ActivityLogError('activity_whatever')
    expectTypeOf(bad.code).toEqualTypeOf<ActivityLogErrorCode>()
  })

  it('activity() options are typed', () => {
    const ok: ActivityOptions = { subject: { type: 'invoices', id: 1 }, causer: null }
    expectTypeOf(ok).toMatchTypeOf<ActivityOptions>()
    // @ts-expect-error: description is text
    const wrong: ActivityOptions = { description: 5 }
    expectTypeOf(wrong).not.toBeAny()
    // @ts-expect-error: a causer needs an id and a type
    const noType: ActivityOptions = { causer: { id: '1' } }
    expectTypeOf(noType).not.toBeAny()
  })

  it('entries and properties are read-only', () => {
    const properties: EntryProperties = { changes: {} }
    // @ts-expect-error: readonly
    properties.truncated = true
    const entry = {} as NewEntry
    // @ts-expect-error: readonly
    entry.event = 'x'
  })
})
