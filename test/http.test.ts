/**
 * The read API end to end, attack-style: the access matrix (guest, no policy, policy says no,
 * owner, admin, auditor), cross-tenant reads, enumeration (every hidden history is the same 404),
 * field-level read rules, strict query parsing and paging.
 */
import type { Policy } from '@strutvane/framework'
import { describe, expect, it } from 'vitest'
import {
  type ActivityApp,
  activityApp,
  actor,
  feedPolicy,
  postPolicy,
  TENANT_A,
  TENANT_B,
} from './helpers/app.ts'

type Entry = {
  id: string
  event: string
  subject: { type: string; id: string } | null
  changes: Record<string, { old?: unknown; new?: unknown }>
  [key: string]: unknown
}

async function seed(fx: ActivityApp, tenant?: string): Promise<void> {
  const owner = actor('7', [], tenant)
  expect(
    (
      await fx.call('POST', '/api/t/posts', {
        actor: owner,
        body: { title: 'Plan', status: 'draft', owner_id: '7', body: 'salary 100' },
      })
    ).status,
  ).toBe(201)
  await fx.call('PATCH', '/api/t/posts/1', {
    actor: owner,
    body: { status: 'sent', body: 'salary 200' },
  })
}

async function history(fx: ActivityApp, path: string, who: ReturnType<typeof actor> | null) {
  return fx.json('GET', path, { actor: who })
}

describe('record history', () => {
  it('serves the owner the history, newest first, without the snapshot', async () => {
    const fx = await activityApp()
    await seed(fx)
    const { status, body } = await history(fx, '/api/activity/posts/1', actor('7'))
    expect(status).toBe(200)
    const data = body['data'] as Entry[]
    expect(data.map((e) => e.event)).toEqual(['updated', 'created'])
    expect(data[0]?.changes).toEqual({
      status: { old: 'draft', new: 'sent' },
      body: { old: 'salary 100', new: 'salary 200' },
    })
    expect(data[0]).toMatchObject({
      causer: { type: 'user', id: '7' },
      subject: { type: 'posts', id: '1' },
    })
    expect(JSON.stringify(body)).not.toContain('snapshot')
    expect(body['next_cursor']).toBeNull()
  })

  it('answers every hidden history with the same 404 (no enumeration)', async () => {
    const fx = await activityApp({ policies: { ActivityLog: feedPolicy } })
    await seed(fx)
    const stranger = actor('8')
    const answers = await Promise.all(
      [
        '/api/activity/posts/1', // exists, but Post has no policy here: deny
        '/api/activity/posts/999', // missing
        '/api/activity/users/1', // not a recorded table
        '/api/activity/posts/..%2F..%2Fetc', // not a key
      ].map((path) => history(fx, path, stranger)),
    )
    for (const answer of answers) {
      expect(answer.status).toBe(404)
      expect(answer.body['code']).toBe('activity_log_not_found')
    }
  })

  it('denies a reader the policy refuses, a guest, and a throwing policy', async () => {
    const throwing: Policy<unknown> = {
      view(): boolean {
        throw new Error('policy bug')
      },
    }
    const fx = await activityApp()
    await seed(fx)
    expect((await history(fx, '/api/activity/posts/1', actor('8'))).status).toBe(404)
    const guest = await history(fx, '/api/activity/posts/1', null)
    expect(guest.status).toBe(401)
    expect(guest.body['code']).toBe('activity_log_unauthenticated')
    const broken = await activityApp({ policies: { Post: throwing as Policy<never> } })
    await seed(broken)
    expect((await history(broken, '/api/activity/posts/1', actor('7'))).status).toBe(404)
  })

  it('lets an admin read any record, and a soft-deleted one only with restore', async () => {
    const fx = await activityApp()
    await seed(fx)
    await fx.call('DELETE', '/api/t/posts/1', { actor: actor('7') })
    const { status, body } = await history(fx, '/api/activity/posts/1', actor('99', ['admin']))
    expect(status).toBe(200)
    expect((body['data'] as Entry[]).map((e) => e.event)).toEqual(['deleted', 'updated', 'created'])
    // The owner may view the live record, but not restore it: its trashed history is hidden.
    expect((await history(fx, '/api/activity/posts/1', actor('7'))).status).toBe(404)
  })

  it('a hard-deleted record has no history page (nothing to authorize against)', async () => {
    const fx = await activityApp()
    await seed(fx)
    await fx.call('DELETE', '/api/t/posts/1?force=1', { actor: actor('7') })
    expect((await history(fx, '/api/activity/posts/1', actor('99', ['admin']))).status).toBe(404)
  })

  it('applies the policy’s readable fields to every entry', async () => {
    const fx = await activityApp()
    await seed(fx)
    const limited = actor('7', ['limited'])
    const { body } = await history(fx, '/api/activity/posts/1', limited)
    for (const entry of body['data'] as Entry[])
      expect(Object.keys(entry.changes).every((name) => name === 'status')).toBe(true)
    expect(JSON.stringify(body)).not.toContain('salary')
  })

  it('a policy whose readableFields misbehaves shows no field', async () => {
    const weird: Policy<unknown> = {
      view: () => true,
      readableFields: () => 'everything' as never,
    }
    const fx = await activityApp({ policies: { Post: weird as Policy<never> } })
    await seed(fx)
    const { body } = await history(fx, '/api/activity/posts/1', actor('7'))
    for (const entry of body['data'] as Entry[]) expect(entry.changes).toEqual({})
  })

  it('filters by event and pages with a cursor', async () => {
    const fx = await activityApp()
    await seed(fx)
    for (let i = 0; i < 3; i += 1)
      await fx.call('PATCH', '/api/t/posts/1', { actor: actor('7'), body: { status: `s${i}` } })
    const first = await history(fx, '/api/activity/posts/1?event=updated&limit=2', actor('7'))
    const page1 = first.body['data'] as Entry[]
    expect(page1.map((e) => e.event)).toEqual(['updated', 'updated'])
    const cursor = String(first.body['next_cursor'])
    const second = await history(
      fx,
      `/api/activity/posts/1?event=updated&limit=2&cursor=${cursor}`,
      actor('7'),
    )
    const page2 = second.body['data'] as Entry[]
    expect(page2).toHaveLength(2)
    expect(second.body['next_cursor']).toBeNull()
    expect(new Set([...page1, ...page2].map((e) => e.id)).size).toBe(4)
  })

  it('refuses unknown or repeated parameters before looking anything up', async () => {
    const fx = await activityApp()
    await seed(fx)
    for (const query of [
      '?evil=1',
      '?limit=0',
      '?limit=101',
      '?cursor=abc',
      '?event=UPDATED',
      '?event=a&event=b',
    ]) {
      const answer = await history(fx, `/api/activity/posts/1${query}`, actor('7'))
      expect(answer.status).toBe(400)
      expect(answer.body['code']).toBe('activity_log_invalid_query')
      expect(String(answer.body['detail'])).not.toContain('evil')
    }
  })
})

describe('custom entries and field rules', () => {
  it('limits custom properties to the readable fields and hides the description', async () => {
    const fx = await activityApp()
    await seed(fx)
    const { activity } = await import('../src/activity.ts')
    await fx.app.run(() =>
      activity('salary.reviewed', {
        subject: { type: 'posts', id: 1 },
        properties: { salary: 120000, status: 'ok' },
        description: 'salary set to 120000',
      }),
    )
    const limited = await history(fx, '/api/activity/posts/1', actor('7', ['limited']))
    const [entry] = limited.body['data'] as Entry[]
    expect(entry?.['properties']).toEqual({ status: 'ok' })
    expect(entry?.['description']).toBeNull()
    expect(JSON.stringify(limited.body)).not.toContain('120000')
    const full = await history(fx, '/api/activity/posts/1', actor('7'))
    const [all] = full.body['data'] as Entry[]
    expect(all?.['properties']).toEqual({ salary: 120000, status: 'ok' })
    expect(all?.['description']).toBe('salary set to 120000')
  })
})

describe('feed', () => {
  it('needs viewAny on ActivityLog: guests 401, others 403, auditors 200', async () => {
    const fx = await activityApp()
    await seed(fx)
    expect((await fx.json('GET', '/api/activity', { actor: null })).status).toBe(401)
    const denied = await fx.json('GET', '/api/activity', { actor: actor('7', ['admin']) })
    expect(denied.status).toBe(403)
    expect(denied.body['code']).toBe('activity_log_forbidden')
    const ok = await fx.json('GET', '/api/activity', { actor: actor('9', ['auditor']) })
    expect(ok.status).toBe(200)
    expect((ok.body['data'] as Entry[]).length).toBe(2)
  })

  it('denies everyone when the app has no ActivityLog policy', async () => {
    const fx = await activityApp({ policies: { Post: postPolicy as Policy<never> } })
    await seed(fx)
    expect((await fx.json('GET', '/api/activity', { actor: actor('9', ['auditor']) })).status).toBe(
      403,
    )
  })

  it('filters strictly', async () => {
    const fx = await activityApp()
    await seed(fx)
    await fx.call('POST', '/api/t/notes', { actor: actor('5'), body: { text: 'n' } })
    const auditor = actor('9', ['auditor'])
    const get = async (query: string): Promise<Entry[]> => {
      const answer = await fx.json('GET', `/api/activity${query}`, { actor: auditor })
      expect(answer.status).toBe(200)
      return answer.body['data'] as Entry[]
    }
    expect((await get('?subject_type=notes')).map((e) => e.subject?.type)).toEqual(['notes'])
    expect(await get('?subject_type=posts&subject_id=1&event=created')).toHaveLength(1)
    expect(await get('?causer_id=5')).toHaveLength(1)
    expect(await get('?log=default')).toHaveLength(3)
    expect(await get('?log=billing')).toHaveLength(0)
    expect(await get(`?since=${fx.clock.now()}`)).toHaveLength(3)
    expect(await get('?until=2026-12-13T10:00:00Z')).toHaveLength(0)
    expect(await get('?since=2026-12-01&until=2027-01-01T00:00:00.000Z')).toHaveLength(3)
    for (const bad of [
      '?subject_id=1',
      '?since=yesterday',
      '?since=2027-01-01&until=2026-01-01',
      "?subject_type=posts'--",
      '?causer_id=%00',
      '?subjet_type=posts',
    ]) {
      const answer = await fx.json('GET', `/api/activity${bad}`, { actor: auditor })
      expect(answer.status).toBe(400)
    }
  })

  it('applies each subject’s readable fields in the feed too', async () => {
    const fx = await activityApp()
    await seed(fx)
    const { body } = await fx.json('GET', '/api/activity', {
      actor: actor('9', ['auditor', 'limited']),
    })
    expect(JSON.stringify(body)).not.toContain('salary')
  })
})

describe('tenancy (attack-style)', () => {
  it.each(['sqlite', 'pglite'] as const)(
    'never shows another tenant’s entries (%s)',
    async (engine) => {
      const fx = await activityApp({ engine, tenancy: true })
      await seed(fx, TENANT_A)
      // Tenant B's admin and auditor ask for tenant A's record 1 and feed.
      const intruder = actor('66', ['admin', 'auditor'], TENANT_B)
      const own = await history(fx, '/api/activity/posts/1', intruder)
      expect(own.status).toBe(404)
      const feed = await fx.json('GET', '/api/activity', { actor: intruder })
      expect(feed.status).toBe(200)
      expect(feed.body['data']).toEqual([])
      const filtered = await fx.json('GET', '/api/activity?subject_type=posts&subject_id=1', {
        actor: intruder,
      })
      expect(filtered.body['data']).toEqual([])
      // Tenant A's auditor sees them.
      const insider = await fx.json('GET', '/api/activity', {
        actor: actor('9', ['auditor'], TENANT_A),
      })
      expect((insider.body['data'] as Entry[]).length).toBe(2)
    },
  )

  it('a request without a tenant gets 403 tenant_required', async () => {
    const fx = await activityApp({ tenancy: true })
    await seed(fx, TENANT_A)
    const platform = actor('1', ['admin', 'auditor'])
    const feed = await fx.json('GET', '/api/activity', { actor: platform })
    expect(feed.status).toBe(403)
    expect(feed.body['code']).toBe('activity_log_tenant_required')
    // The history path says 404 instead: it must not reveal which tables are recorded.
    expect((await history(fx, '/api/activity/posts/1', platform)).status).toBe(404)
  })
})

describe('availability', () => {
  it('answers a key the engine refuses with the same 404, warning at most once a minute', async () => {
    const fx = await activityApp({ engine: 'pglite' })
    await seed(fx)
    for (const path of ['/api/activity/posts/not-a-number', '/api/activity/posts/also-bad']) {
      const answer = await history(fx, path, actor('99', ['admin']))
      expect(answer.status).toBe(404)
      expect(answer.body['code']).toBe('activity_log_not_found')
    }
    expect(
      fx.logger.messages('warn').filter((m) => m === 'activity-log: a subject could not be loaded'),
    ).toHaveLength(1)
  })

  it('answers 503 when the table is missing, and logs without data', async () => {
    const fx = await activityApp({ tables: false })
    const answer = await fx.json('GET', '/api/activity', { actor: actor('9', ['auditor']) })
    expect(answer.status).toBe(503)
    expect(answer.body['code']).toBe('activity_log_unavailable')
    expect(fx.logger.messages('warn')).toContain('activity-log: a read failed')
  })

  it('sends no-store and defensive headers', async () => {
    const fx = await activityApp()
    const response = await fx.call('GET', '/api/activity', { actor: actor('9', ['auditor']) })
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  })
})
