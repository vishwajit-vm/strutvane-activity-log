/**
 * `node strut activity:prune`: delete entries older than the retention (Laravel's
 * `activity:clean`). The provider schedules it daily.
 *
 * Under PostgreSQL row-level security the runtime role only sees the tenant set for the
 * transaction (ADR-0007), and 0.4.2 has no way to list tenants (RFC §9 gap 4). So without
 * `--tenant`, the command deletes what the connection can see (everything on SQLite and MySQL, or
 * without tenancy; nothing of any tenant under RLS), and `--tenant=<uuid>` (repeatable) prunes the
 * named tenants inside their own scope. Active tenants are also pruned on write (RFC §7).
 *
 * From framework 0.8 (framework#188) a cross-tenant statement that RLS would turn into "no rows"
 * is refused with `tenant_bypass_blocked_by_rls` instead of silently deleting nothing. Without
 * `--tenant` that refusal is expected under RLS, and the daily schedule must not fail every day
 * because of it: the command deletes nothing, as before, and now says why in a warning.
 *
 * @module
 */
import type { AnyCommand } from '@strutvane/framework/console'
import { defineCommand } from '@strutvane/framework/console'
import { runWithTenant } from '@strutvane/framework/database'
import { ActivityLogError } from './errors.ts'
import type { ActivityRecorder } from './recorder.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The `activity:prune` command over a recorder, run inside the app (`run` wraps the work in the
 * app's scope, so the ORM uses its connection).
 *
 * @example
 * app.addCommand(pruneCommand(() => recorder, (work) => app.run(work)))
 */
export function pruneCommand(
  recorder: () => ActivityRecorder,
  run: <T>(work: () => Promise<T>) => Promise<T>,
): AnyCommand {
  return defineCommand({
    name: 'activity:prune',
    description: 'Delete activity log entries older than the retention period',
    details:
      'Keeps entries for retentionDays (config/activity.ts, ACTIVITY_LOG_RETENTION_DAYS). With PostgreSQL and tenancy, name the tenants to prune with --tenant: row-level security hides the others.',
    flags: {
      days: { type: 'string', description: 'Keep this many days instead of retentionDays' },
      tenant: {
        type: 'string',
        multiple: true,
        description: 'Prune only this tenant (repeatable)',
      },
    },
    examples: ['node strut activity:prune', 'node strut activity:prune --days=90'],
    async run(ctx) {
      const days = ctx.flags.days === undefined ? undefined : parseDays(ctx.flags.days)
      const tenants = tenantList(ctx.flags.tenant)
      const deleted = await run(async () => {
        if (tenants.length === 0) {
          try {
            return await recorder().prune(undefined, days)
          } catch (error) {
            if (!isBlockedByRls(error)) throw error
            ctx.out.warn(RLS_HIDES_TENANTS)
            return 0
          }
        }
        let total = 0
        for (const tenant of tenants)
          total += await runWithTenant(tenant, () => recorder().prune(tenant, days))
        return total
      })
      ctx.out.success(`Deleted ${deleted} activity log ${deleted === 1 ? 'entry' : 'entries'}.`)
      return { data: { deleted } }
    },
  })
}

/** What `activity:prune` without `--tenant` says when row-level security hides every tenant. */
export const RLS_HIDES_TENANTS =
  'PostgreSQL row-level security hides every tenant from this database role, so no entries were pruned. Active tenants prune their own entries as they write.\n  → To prune now, name the tenants: node strut activity:prune --tenant=<tenant id> (repeatable).'

/**
 * The framework's refusal of a cross-tenant statement under RLS (0.8+, framework#188). Matched by
 * its stable code, not by class, because the peer range still accepts framework versions that
 * don't export `TenantBypassBlockedError`.
 */
function isBlockedByRls(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'tenant_bypass_blocked_by_rls'
  )
}

function parseDays(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,4}$/.test(value))
    throw new ActivityLogError(
      'activity_log_invalid_config',
      '--days must be a whole number of days from 1 to 99999',
    )
  return Number(value)
}

function tenantList(value: unknown): string[] {
  const list = value === undefined ? [] : Array.isArray(value) ? value : [value]
  for (const tenant of list)
    if (typeof tenant !== 'string' || !UUID.test(tenant))
      throw new ActivityLogError(
        'activity_log_invalid_config',
        '--tenant must be a tenant id (a UUID)',
      )
  return list as string[]
}
