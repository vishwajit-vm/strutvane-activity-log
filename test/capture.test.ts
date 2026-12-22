/**
 * Capture end to end, in a real booted Application on SQLite and PGlite: model events become
 * entries with the actor, tenant, request id and old → new values; secrets never reach the table;
 * empty updates write nothing; a failing write never breaks the request; pruning on write.
 */
import { describe, expect, it } from 'vitest'
import { activity } from '../src/activity.ts'
import { ActivityRecorderToken } from '../src/tokens.ts'
import {
  type ActivityApp,
  activityApp,
  actor,
  type EngineName,
  TENANT_A,
  TENANT_B,
} from './helpers/app.ts'

const ENGINES: readonly EngineName[] = ['sqlite', 'pglite']

function properties(row: Record<string, unknown>): Record<string, unknown> {
  const value = row['properties']
  return (typeof value === 'string' ? JSON.parse(value) : value) as Record<string, unknown>
}

async function post(
  fx: ActivityApp,
  body: Record<string, unknown>,
  who = actor('7'),
): Promise<void> {
  expect((await fx.call('POST', '/api/t/posts', { actor: who, body })).status).toBe(201)
}

describe.each(ENGINES)('capture on %s', (engine) => {
  it('records the lifecycle with actor, request id and old → new values', async () => {
    const fx = await activityApp({ engine })
    const who = actor('7')
    await post(fx, { title: 'Hello', status: 'draft', owner_id: '7' })
    await fx.call('PATCH', '/api/t/posts/1', { actor: who, body: { status: 'published' } })
    await fx.call('PATCH', '/api/t/posts/1', { actor: who, body: { title: 'Hello again' } })
    await fx.call('DELETE', '/api/t/posts/1', { actor: who })
    await fx.call('DELETE', '/api/t/posts/1?restore=1', { actor: who })
    await fx.call('DELETE', '/api/t/posts/1?force=1', { actor: who })
    const rows = await fx.rows()
    expect(rows.map((r) => r['event'])).toEqual([
      'created',
      'updated',
      'updated',
      'deleted',
      'restored',
      'deleted',
    ])
    for (const row of rows) {
      expect(row['subject_type']).toBe('posts')
      expect(row['subject_id']).toBe('1')
      expect(row['causer_type']).toBe('user')
      expect(row['causer_id']).toBe('7')
      expect(String(row['request_id'])).toMatch(/^[0-9a-f-]{36}$/)
      expect(row['log_name']).toBe('default')
    }
    const [created, first, second, soft, , hard] = rows.map(properties)
    expect(created?.['changes']).toMatchObject({
      title: { new: 'Hello' },
      status: { new: 'draft' },
    })
    expect(first?.['changes']).toEqual({ status: { old: 'draft', new: 'published' } })
    // The old title comes from the snapshot two entries back (only status changed in between).
    expect(second?.['changes']).toEqual({ title: { old: 'Hello', new: 'Hello again' } })
    expect(soft).toMatchObject({ soft: true, changes: { status: { old: 'published' } } })
    expect(hard).toMatchObject({ soft: false, changes: { title: { old: 'Hello again' } } })
    // Ids are never attributes (the key is the subject), and timestamps are ignored by default.
    expect(Object.keys(created?.['changes'] as object)).not.toContain('id')
    expect(Object.keys(created?.['changes'] as object)).not.toContain('created_at')
  })

  it('never stores a secret: hidden columns, secret names, redact keys, pasted credentials', async () => {
    const fx = await activityApp({ engine })
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U' // trufflehog:ignore
    await post(fx, {
      title: 'Secrets',
      secret_note: 'hidden-by-the-model-7f3a',
      api_token: 'tok-secret-by-name-91c2',
      email: 'someone@example.test',
      body: `call with Bearer abcdefghijklmnop and ${jwt}; db postgres://app:hunter2pass@db/x; password=Sup3rSecret!`, // trufflehog:ignore
      meta: { password: 'nested-pass-55', nested: { apiKey: 'nested-key-66', ok: 'visible' } },
    })
    await fx.call('PATCH', '/api/t/posts/1', {
      actor: actor('7'),
      body: { secret_note: 'hidden-changed-8e1d', api_token: 'tok-changed-0b7e' },
    })
    const rows = await fx.rows()
    // An update of only hidden columns writes nothing: their names aren't stored either.
    expect(rows).toHaveLength(1)
    const stored = JSON.stringify(rows)
    for (const secret of [
      'hidden-by-the-model-7f3a',
      'tok-secret-by-name-91c2',
      'secret_note',
      'api_token',
      'someone@example.test',
      'abcdefghijklmnop',
      jwt,
      'hunter2pass',
      'Sup3rSecret!',
      'nested-pass-55',
      'nested-key-66',
    ])
      expect(stored).not.toContain(secret)
    expect(stored).toContain('visible')
    expect(stored).toContain('[REDACTED]')
  })

  it('skips updates of nothing loggable, and honours only / except / events', async () => {
    const fx = await activityApp({
      engine,
      settings: {
        models: { posts: { only: ['status', 'title'], except: ['title'], events: ['updated'] } },
      },
    })
    await post(fx, { title: 'A', status: 'draft', owner_id: '7' })
    await fx.call('PATCH', '/api/t/posts/1', {
      actor: actor('7'),
      body: { owner_id: '8', title: 'B' },
    })
    await fx.call('PATCH', '/api/t/posts/1', { actor: actor('7'), body: { status: 'sent' } })
    const rows = await fx.rows()
    expect(rows.map((r) => r['event'])).toEqual(['updated'])
    // No earlier entry (created isn't recorded): old is unknown, and said so.
    expect(properties(rows[0] ?? {})).toEqual({
      changes: { status: { new: 'sent' } },
      old_known: false,
    })
  })

  it('records a console change (no actor) and a change without a request', async () => {
    const fx = await activityApp({ engine })
    await fx.app.run(async () => {
      const { Post } = await import('./helpers/app.ts')
      await Post.forceCreate({ title: 'From a command' })
    })
    const [row] = await fx.rows()
    expect(row?.['causer_id']).toBeNull()
    expect(row?.['request_id']).toBeNull()
  })

  it('serializes writes about one record, so old values stay exact under concurrency', async () => {
    const fx = await activityApp({ engine })
    await post(fx, { title: 'T', status: 's0' })
    for (let i = 1; i <= 6; i += 1)
      await fx.call('PATCH', '/api/t/posts/1', { actor: actor('7'), body: { status: `s${i}` } })
    const updates = (await fx.rows()).filter((r) => r['event'] === 'updated').map(properties)
    updates.forEach((p, i) => {
      expect(p['changes']).toEqual({ status: { old: `s${i}`, new: `s${i + 1}` } })
    })
  })
})

describe('tenancy', () => {
  it.each(ENGINES)('files entries under the tenant of the change (%s)', async (engine) => {
    const fx = await activityApp({ engine, tenancy: true })
    await post(fx, { title: 'A1' }, actor('1', [], TENANT_A))
    await post(fx, { title: 'B1' }, actor('2', [], TENANT_B))
    const rows = await fx.rows()
    expect(rows.map((r) => [r['tenant_id'], r['causer_id']])).toEqual([
      [TENANT_A, '1'],
      [TENANT_B, '2'],
    ])
  })

  it('does not record a change that has no tenant at all, and says so once', async () => {
    const fx = await activityApp({ tenancy: true })
    await fx.app.run(async () => {
      const { Note } = await import('./helpers/app.ts')
      await Note.forceCreate({ text: 'global, from the console' })
      await Note.forceCreate({ text: 'again' })
    })
    expect(await fx.rows()).toEqual([])
    expect(
      fx.logger.messages('warn').filter((m) => m.includes('they have no tenant')),
    ).toHaveLength(1)
  })

  it('does not file a global row changed in a request under the request tenant', async () => {
    const fx = await activityApp({ tenancy: true })
    expect(
      (
        await fx.call('POST', '/api/t/notes', {
          actor: actor('1', [], TENANT_A),
          body: { text: 'x' },
        })
      ).status,
    ).toBe(201)
    expect(await fx.rows()).toEqual([])
    expect(fx.logger.messages('warn')).toContain(
      'activity-log: changes of this table are not recorded, they have no tenant',
    )
  })

  it('drops an event naming another tenant than the one the code runs in', async () => {
    const fx = await activityApp({ tenancy: true })
    const { runWithTenant } = await import('@strutvane/framework/database')
    const recorder = fx.app.make(ActivityRecorderToken)
    await fx.app.run(() =>
      runWithTenant(TENANT_A, () =>
        recorder.record('posts', 'created', {
          id: 'e',
          type: 'post.created',
          version: 1,
          payload: { table: 'posts', key: 1, record: { title: 'forged' } },
          occurredAt: new Date().toISOString(),
          idempotencyKey: 'e',
          tenantId: TENANT_B,
        }),
      ),
    )
    expect(await fx.rows()).toEqual([])
  })
})

describe('failure', () => {
  it('a failing write (no table) never breaks the request, and is logged without data', async () => {
    const fx = await activityApp({ tables: false })
    // posts doesn't exist either here, so create both tables minus activity_log by hand.
    const { sql } = await import('@strutvane/framework/database')
    await fx.connection.run(
      sql`CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, status TEXT, secret_note TEXT, api_token TEXT, email TEXT, owner_id TEXT, body TEXT, meta TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT)`,
    )
    await post(fx, { title: 'still saved' })
    await post(fx, { title: 'and again' })
    const warnings = fx.logger.entries.filter(
      (e) => e.message === 'activity-log: an entry could not be written',
    )
    expect(warnings).toHaveLength(1)
    expect(JSON.stringify(warnings)).not.toContain('still saved')
  })

  it('ignores events it does not own (another table sharing the singular, a bad key)', async () => {
    const fx = await activityApp()
    const recorder = fx.app.make(ActivityRecorderToken)
    const event = (payload: unknown) => ({
      id: 'e',
      type: 'post.created',
      version: 1,
      payload,
      occurredAt: new Date().toISOString(),
      idempotencyKey: 'e',
    })
    await fx.app.run(async () => {
      await recorder.record('posts', 'created', event({ table: 'post', key: 1, record: {} }))
      await recorder.record('posts', 'created', event('not an object'))
      await recorder.record('missing', 'created', event({ table: 'missing', key: 1, record: {} }))
      await recorder.record(
        'posts',
        'created',
        event({ table: 'posts', key: { evil: 1 }, record: {} }),
      )
      await recorder.record('posts', 'created', event({ table: 'posts', key: 1, record: null }))
    })
    expect(await fx.rows()).toEqual([])
    expect(fx.logger.messages('warn')).toContain(
      'activity-log: a model event was not recorded, its key is not a plain id',
    )
  })
})

describe('retention on write', () => {
  it('prunes old entries on write, at most once per interval', async () => {
    const fx = await activityApp({
      settings: { models: { posts: {} }, retentionDays: 1, pruneEveryMinutes: 10_080 },
    })
    const titles = async (): Promise<unknown[]> =>
      (await fx.rows()).map(
        (r) => (properties(r)['changes'] as Record<string, { new?: unknown }>)['title']?.new,
      )
    await post(fx, { title: 'first' }) // prunes (nothing old yet) and starts the interval
    fx.clock.advance(2 * 86_400_000)
    await post(fx, { title: 'second' }) // within the 7-day interval: no prune
    expect(await titles()).toEqual(['first', 'second'])
    fx.clock.advance(6 * 86_400_000)
    await post(fx, { title: 'third' }) // interval over: both older entries go
    expect(await titles()).toEqual(['third'])
  })

  it('keeps everything with retentionDays 0', async () => {
    const fx = await activityApp({ settings: { models: { posts: {} }, retentionDays: 0 } })
    await post(fx, { title: 'a' })
    fx.clock.advance(5000 * 86_400_000)
    await post(fx, { title: 'b' })
    expect(await fx.rows()).toHaveLength(2)
    expect(await fx.app.run(() => fx.app.make(ActivityRecorderToken).prune(undefined))).toBe(0)
  })
})

describe('activity()', () => {
  it('writes custom entries with redacted properties, in the caller’s transaction', async () => {
    const fx = await activityApp({ tenancy: true })
    const { Post } = await import('./helpers/app.ts')
    const { runWithTenant, transaction } = await import('@strutvane/framework/database')
    await fx.app.run(() =>
      runWithTenant(TENANT_A, async () => {
        const created = await Post.forceCreate({ title: 'Invoice' })
        expect(
          await activity('invoice.sent', {
            subject: created,
            properties: { channel: 'email', password: 'nope-123', email: 'billing@acme.test' },
            description: 'Sent with token=abc123def',
            log: 'billing',
            causer: { id: 'ops', type: 'user' },
          }),
        ).toBe(true)
        await activity('export.finished', { subject: { type: 'posts', id: 99 }, causer: null })
        await expect(
          transaction(async () => {
            await activity('rolled.back')
            throw new Error('undo')
          }),
        ).rejects.toThrow('undo')
      }),
    )
    const rows = (await fx.rows()).filter((r) => r['event'] !== 'created')
    expect(rows.map((r) => r['event'])).toEqual(['invoice.sent', 'export.finished'])
    const [sent, exported] = rows
    expect(sent).toMatchObject({
      log_name: 'billing',
      subject_type: 'posts',
      causer_id: 'ops',
      tenant_id: TENANT_A,
    })
    expect(properties(sent ?? {})).toEqual({
      custom: { channel: 'email', password: '[REDACTED]', email: '[REDACTED]' },
    })
    expect(sent?.['description']).toBe('Sent with token=[REDACTED]')
    expect(exported).toMatchObject({ subject_id: '99', causer_id: null })
  })

  it('refuses bad input loudly, and says when the package is missing or off', async () => {
    const fx = await activityApp()
    await fx.app.run(async () => {
      await expect(activity('Bad Name')).rejects.toMatchObject({
        code: 'activity_log_invalid_entry',
      })
      await expect(activity('ok', { log: 'NOPE' })).rejects.toMatchObject({
        code: 'activity_log_invalid_entry',
      })
      await expect(
        activity('ok', { subject: { type: 'posts; drop', id: 1 } }),
      ).rejects.toMatchObject({
        code: 'activity_log_invalid_entry',
      })
      await expect(activity('ok', { subject: { nope: true } })).rejects.toMatchObject({
        code: 'activity_log_invalid_entry',
      })
      await expect(activity('ok', { properties: { __proto__: 1 } as never })).resolves.toBe(true)
      await expect(
        activity('ok', {
          properties: JSON.parse('{"__proto__":{"polluted":1}}') as Record<string, unknown>,
        }),
      ).rejects.toMatchObject({ code: 'activity_log_invalid_entry' })
      await expect(activity('ok', { properties: ['x'] as never })).rejects.toMatchObject({
        code: 'activity_log_invalid_entry',
      })
      await expect(activity('ok', { description: 5 as never })).rejects.toMatchObject({
        code: 'activity_log_invalid_entry',
      })
    })
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    const off = await activityApp({ settings: { enabled: false } })
    await expect(off.app.run(() => activity('x'))).resolves.toBe(false)
  })
})
