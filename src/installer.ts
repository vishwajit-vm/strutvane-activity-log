/**
 * `@strutvane/activity-log/installer`: what `node strut install:activity-log` (and
 * `node strut add activity-log`) does to an app. Declared in package.json `strutvane.installer`.
 *
 * Install:
 * 1. writes `config/activity.ts` and `app/policies/activity-log.policy.ts` (never overwriting
 *    yours);
 * 2. writes the `create_activity_log_table` migration (fixed name: installing twice never makes a
 *    second copy), with the tenant column when the app has tenancy (`--tenancy` /
 *    `--no-tenancy`, else `config/tenancy.ts` saying `enabled: true`);
 * 3. adds `ACTIVITY_LOG_ENABLED=true` and `ACTIVITY_LOG_RETENTION_DAYS=365` to `.env` and
 *    `.env.example`;
 * 4. lists `ActivityLogServiceProvider` in `bootstrap/providers.ts` and `activity` in
 *    `config/index.ts` (the devkit's `AppPatcher`: a file it doesn't recognise is left alone and
 *    the lines to add are printed).
 *
 * Every step is idempotent and independent of other packages, so the install order never changes
 * the result (ECOSYSTEM rule 3).
 *
 * Uninstall removes the provider, the config-index entry and the env keys, and keeps the config
 * file, the policy, the migration and the table (dropping an audit table is a decision for a
 * migration, never a side effect).
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
} from './install/stubs.ts'

const ENV_KEYS = ['ACTIVITY_LOG_ENABLED', 'ACTIVITY_LOG_RETENTION_DAYS'] as const
const PROVIDER = {
  specifier: '@strutvane/activity-log/provider',
  name: 'ActivityLogServiceProvider',
}
const CONFIG = { specifier: './activity.ts', name: 'activity' }

/**
 * The installer (see the module docs).
 *
 * @example
 * await runInstaller(installer, { projectRoot: '/srv/shop', answers: { tenancy: true } })
 */
export const installer: DevkitInstaller = {
  name: '@strutvane/activity-log',
  description: 'Activity log: config, feed policy, activity_log migration and provider',
  async install(ctx: DevkitInstallContext): Promise<void> {
    await writeOnce(ctx, CONFIG_PATH, CONFIG_SOURCE)
    await writeOnce(ctx, POLICY_PATH, POLICY_SOURCE)
    if (!(await ctx.fs.exists(MIGRATION_PATH))) {
      const { tenancy, column } = await tenancyOf(ctx)
      await ctx.fs.write(MIGRATION_PATH, migrationSource(tenancy, column))
      if (tenancy)
        ctx.log.info(
          'Tenancy is on: activity_log gets a tenant column (and row-level security on PostgreSQL).',
        )
    }
    await ctx.env.add('Activity log (@strutvane/activity-log)', [
      {
        key: 'ACTIVITY_LOG_ENABLED',
        value: 'true',
        comment: 'Record changes of the models listed in config/activity.ts',
      },
      {
        key: 'ACTIVITY_LOG_RETENTION_DAYS',
        value: '365',
        comment: 'Days entries are kept before activity:prune deletes them (0 keeps them forever)',
      },
    ])
    await ctx.app.addProvider(PROVIDER)
    await ctx.app.addConfig(CONFIG)
    ctx.log.info('Run `node strut migrate` to create the activity_log table.')
    ctx.log.info(
      'List the tables to record under models in config/activity.ts, and grant the feed in app/policies/activity-log.policy.ts.',
    )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await ctx.app.removeProvider(PROVIDER)
    await ctx.app.removeConfig(CONFIG)
    await ctx.env.remove(ENV_KEYS)
    ctx.log.info(
      `Kept ${CONFIG_PATH}, ${POLICY_PATH}, the migration and the activity_log table. Remove them yourself if you no longer need them.`,
    )
  },
}

export default installer

async function writeOnce(ctx: DevkitInstallContext, path: string, source: string): Promise<void> {
  if (await ctx.fs.exists(path)) ctx.log.info(`${path} exists; kept as it is.`)
  else await ctx.fs.write(path, source)
}

/**
 * Does the app use tenancy, and with which column? An explicit answer (`--tenancy` /
 * `--no-tenancy`) wins; otherwise `config/tenancy.ts` (plain data in the skeleton) saying
 * `enabled: true`, and its `column` (default `tenant_id`).
 */
async function tenancyOf(
  ctx: DevkitInstallContext,
): Promise<{ readonly tenancy: boolean; readonly column: string }> {
  const exists = await ctx.fs.exists('config/tenancy.ts')
  // Comments first: the skeleton's own comment mentions enabled: true in prose.
  const code = exists
    ? (await ctx.fs.read('config/tenancy.ts'))
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"])\/\/.*$/gm, '$1')
    : ''
  const column = /\bcolumn\s*:\s*['"]([a-z][a-z0-9_]{0,62})['"]/.exec(code)?.[1] ?? 'tenant_id'
  const answer = ctx.answers['tenancy']
  const tenancy = typeof answer === 'boolean' ? answer : /\benabled\s*:\s*true\b/.test(code)
  return { tenancy, column }
}
