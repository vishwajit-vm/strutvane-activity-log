/**
 * Row-level security on PostgreSQL (PGlite), as a non-owner runtime role (ADR-0007 rule 4): the
 * installer's tenant migration enables the RESTRICTIVE policy, so even SQL that forgets the tenant
 * (or names the other one) sees and writes nothing outside the transaction's tenant.
 */
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { RLS_HIDES_TENANTS } from '../src/commands.ts'
import { activityApp, actor, TENANT_A, TENANT_B } from './helpers/app.ts'

describe('row-level security (PGlite, runtime role)', () => {
  it('records and reads per tenant under RLS', async () => {
    const fx = await activityApp({ engine: 'pglite', tenancy: true, runtimeRole: true })
    for (const [tenant, id] of [
      [TENANT_A, '1'],
      [TENANT_B, '2'],
    ] as const) {
      expect(
        (
          await fx.call('POST', '/api/t/posts', {
            actor: actor(id, [], tenant),
            body: { title: `post of ${id}`, owner_id: id },
          })
        ).status,
      ).toBe(201)
    }
    const feedA = await fx.json('GET', '/api/activity', {
      actor: actor('9', ['auditor'], TENANT_A),
    })
    expect(feedA.status).toBe(200)
    expect(JSON.stringify(feedA.body)).toContain('post of 1')
    expect(JSON.stringify(feedA.body)).not.toContain('post of 2')
  })

  it('hides every row from SQL that names no tenant, and refuses writes into another tenant', async () => {
    const fx = await activityApp({ engine: 'pglite', tenancy: true, runtimeRole: true })
    await fx.call('POST', '/api/t/posts', { actor: actor('1', [], TENANT_A), body: { title: 'a' } })
    // RLS would show the runtime role no rows without a tenant, so framework 0.8 refuses the
    // statement instead of answering 0 (framework#188).
    await expect(
      fx.app.run(() =>
        runWithoutTenant('attack test', () =>
          fx.connection.run(unsafeRaw('attack test', sql`SELECT COUNT(*) AS n FROM activity_log`)),
        ),
      ),
    ).rejects.toMatchObject({ code: 'tenant_bypass_blocked_by_rls' })
    const who = await fx.connection.run(sql`SELECT current_user AS u`)
    expect(who.rows[0]?.['u']).toBe('app_runtime')
    const asA = await fx.app.run(() =>
      runWithoutTenant('attack test', () =>
        fx.connection.run(unsafeRaw('attack test', sql`SELECT COUNT(*) AS n FROM activity_log`), {
          tenantId: TENANT_A,
        }),
      ),
    )
    expect(Number(asA.rows[0]?.['n'])).toBe(1)
    const asB = await fx.app.run(() =>
      runWithoutTenant('attack test', () =>
        fx.connection.run(
          unsafeRaw(
            'attack test',
            sql`SELECT COUNT(*) AS n FROM activity_log WHERE tenant_id = ${TENANT_A}`,
          ),
          { tenantId: TENANT_B },
        ),
      ),
    )
    expect(Number(asB.rows[0]?.['n'])).toBe(0)
    await expect(
      fx.app.run(() =>
        runWithoutTenant('attack test', () =>
          fx.connection.run(
            unsafeRaw(
              'attack test',
              sql`INSERT INTO activity_log (tenant_id, log_name, event, properties, logged_at) VALUES (${TENANT_A}, 'default', 'forged', '{}', 0)`,
            ),
            { tenantId: TENANT_B },
          ),
        ),
      ),
    ).rejects.toThrow()
  })

  it('prunes a named tenant only, inside its own scope', async () => {
    const fx = await activityApp({
      engine: 'pglite',
      tenancy: true,
      runtimeRole: true,
      settings: { models: { posts: {} }, retentionDays: 0 },
    })
    await fx.call('POST', '/api/t/posts', { actor: actor('1', [], TENANT_A), body: { title: 'a' } })
    await fx.call('POST', '/api/t/posts', { actor: actor('2', [], TENANT_B), body: { title: 'b' } })
    fx.clock.advance(10 * 86_400_000)
    const command = fx.app.commands.find((c) => c.name === 'activity:prune')
    const lines: string[] = []
    const warnings: string[] = []
    const run = (flags: Record<string, unknown>) =>
      command?.run({
        flags,
        out: {
          success: (line: string) => lines.push(line),
          warn: (line: string) => warnings.push(line),
        },
      } as never)
    // Without --tenant, RLS hides every tenant's rows from the runtime role: nothing is deleted,
    // and the command says why instead of failing (the daily schedule runs it this way).
    expect(await run({ days: '1' })).toEqual({ data: { deleted: 0 } })
    expect(warnings).toEqual([RLS_HIDES_TENANTS])
    expect(await run({ days: '1', tenant: [TENANT_A] })).toEqual({ data: { deleted: 1 } })
    expect(lines.at(-1)).toBe('Deleted 1 activity log entry.')
  })
})
