/**
 * The files `node strut install:activity-log` writes into an app: `config/activity.ts`, the feed
 * policy and the `activity_log` migration. The app owns them afterwards (the Laravel way).
 *
 * The migration's file name carries a fixed timestamp, so installing twice (or in any order with
 * other packages) never creates a second copy: the installer only writes it when it is missing.
 *
 * @module
 */

/** Where the installer writes the config file, relative to the app root. */
export const CONFIG_PATH = 'config/activity.ts'

/** Where the installer writes the feed policy. */
export const POLICY_PATH = 'app/policies/activity-log.policy.ts'

/** The migration's file name (without folder). */
export const MIGRATION_FILE_NAME = '2026_12_13_000000_create_activity_log_table.ts'

/** Where the installer writes the migration, relative to the app root. */
export const MIGRATION_PATH: string = `database/migrations/${MIGRATION_FILE_NAME}`

/**
 * The config file's source: plain data read from `.env`, so it can be cached with
 * `node strut config:cache`.
 *
 * @example
 * await fs.write(CONFIG_PATH, CONFIG_SOURCE)
 */
export const CONFIG_SOURCE: string = `// The activity log (@strutvane/activity-log): who changed what, and when, for the models below.
// Every value has a safe default; delete what you don't change.
//
// Each listed table records created, updated, deleted and restored (through the model's own
// save(), delete() and restore(); mass updates such as Post.where(…) are not seen). Hidden and
// secret columns are never stored; the keys in redact are stored as [REDACTED].
//
// Reading: GET /api/activity/<table>/<id> needs the model policy's view on that record;
// GET /api/activity (the feed) needs viewAny in app/policies/activity-log.policy.ts.
// Custom entries: await activity('invoice.sent', { subject: invoice }) from '@strutvane/activity-log'.
import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  enabled: env.boolean('ACTIVITY_LOG_ENABLED', true),
  /** Tables to record, for example: invoices: { only: ['status', 'total'] }, customers: {} */
  models: {},
  /** More keys whose values are never stored (secrets such as password and token always are). */
  redact: ['email', 'phone'],
  /** Attributes never stored for any model. */
  ignore: ['created_at', 'updated_at', 'deleted_at'],
  /** Days entries are kept (0 keeps them forever). node strut activity:prune runs daily. */
  retentionDays: env.integer('ACTIVITY_LOG_RETENTION_DAYS', 365),
  path: '/api/activity',
}))
`

/**
 * The feed policy's source: denies everyone until the app says who may read the feed.
 *
 * @example
 * await fs.write(POLICY_PATH, POLICY_SOURCE)
 */
export const POLICY_SOURCE: string = `// Who may read the activity feed (@strutvane/activity-log): GET /api/activity, every change of
// every recorded model in the reader's tenant. Deny by default: nobody may, until you say who.
//
// A record's own history (GET /api/activity/<table>/<id>) does not use this policy: it follows
// the model's policy (view on that record).
import type { AuthUser } from '@strutvane/framework'

export default class ActivityLogPolicy {
  viewAny(user: AuthUser | null): boolean {
    // For example: return user !== null && user.roles.includes('auditor')
    // With teams, check the role the user holds in the current team: the feed shows that
    // team's entries, and a role from another team must not open it.
    void user
    return false
  }
}
`

/**
 * The migration's source. With tenancy on (`config/tenancy.ts` says `enabled: true`), the table
 * gets the tenant column, so the ORM scopes it and PostgreSQL enables row-level security for it
 * (ADR-0007), and its indexes lead with the tenant.
 *
 * @example
 * await fs.write(MIGRATION_PATH, migrationSource(false))
 */
export function migrationSource(tenancy: boolean, column = 'tenant_id'): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(column))
    throw new TypeError('The tenant column must be a lowercase column name, such as tenant_id.')
  const tenant = tenancy ? `        t.tenant('${column}')\n` : ''
  const lead = tenancy ? `'${column}', ` : ''
  return `import { migration } from '@strutvane/framework/schema'

// The activity log's table (@strutvane/activity-log): one row per recorded change or activity()
// call. properties holds the redacted changes; snapshot (never served) is the redacted record
// after the change, which the next entry's old values come from. logged_at is epoch milliseconds.
// { internal: true }: no API resource and no admin screen of its own.
export default migration({
  up(schema) {
    schema.create(
      'activity_log',
      (t) => {
        t.id()
${tenant}        t.string('log_name', 64)
        t.string('event', 64)
        t.string('subject_type', 64).nullable()
        t.string('subject_id', 128).nullable()
        t.string('causer_type', 32).nullable()
        t.string('causer_id', 128).nullable()
        t.string('request_id', 64).nullable()
        t.string('description', 255).nullable()
        t.json('properties')
        t.json('snapshot').nullable().hidden()
        t.bigInteger('logged_at')
        t.index([${lead}'subject_type', 'subject_id'])
        t.index([${lead}'logged_at'])
        t.index([${lead}'causer_id'])
      },
      { internal: true },
    )
  },
  down(schema) {
    schema.dropIfExists('activity_log')
  },
})
`
}
