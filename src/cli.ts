/**
 * The `strutvane.commands` module (package.json): `activity:prune` as the CLI loads it.
 *
 * **Why this exists (acceptance A-14, 2026-12-29).** `node strut` builds its command table from
 * the built-ins, each installed package's `strutvane.commands` module and the app's own
 * `withCommands([…])`. It does **not** run providers to find commands, so the command the
 * provider adds with `app.addCommand()` answered "Unknown command", and the daily scheduled
 * `node strut activity:prune` failed. The CLI imports this module from the app's `node_modules`
 * (only from there: see the framework's contribution rules).
 *
 * The provider still adds the same command to `app.commands` (in-process callers and tests use
 * it); both come from the one {@link pruneCommand} factory, and a test keeps them equal.
 *
 * Each run boots the app (config, the database connection), runs inside the app's scope with no
 * tenant (an operator's tool, like the framework's own `app.commands`; `--tenant` still prunes
 * inside a tenant's scope), and always shuts the app down afterwards.
 *
 * Failure scenarios:
 * - **No `bootstrap/app.ts`:** the framework's own `missing_bootstrap` error, with its hint.
 * - **The app fails to boot:** the boot error; the app is still shut down.
 * - **The activity log is switched off:** `activity_log_disabled`, saying how to turn it on,
 *   instead of a container error.
 *
 * @module
 */
import { type Application, loadApplication } from '@strutvane/framework'
import type { AnyCommand } from '@strutvane/framework/console'
import { CliError, EXIT } from '@strutvane/framework/console'
import { runWithoutTenant } from '@strutvane/framework/database'
import { pruneCommand } from './commands.ts'
import type { ActivityRecorder } from './recorder.ts'
import { ActivityRecorderToken } from './tokens.ts'

/** How a command reaches the app (tests replace the loader). */
export interface CliDeps {
  /** Import `<root>/bootstrap/app.ts` without booting it. Default: the framework's loader. */
  readonly load: (root: string) => Promise<Application>
}

const DEFAULT_DEPS: CliDeps = { load: loadApplication }

/**
 * Wrap commands so each one runs inside a freshly booted app. `build` receives an accessor for
 * that app: call it only while a command runs (it throws otherwise).
 *
 * @example
 * const commands = bootedCommands((app) => [defineCommand({ name: 'x:y', description: '…', run: () => app().run(work) })])
 */
export function bootedCommands(
  build: (app: () => Application) => readonly AnyCommand[],
  deps: CliDeps = DEFAULT_DEPS,
): AnyCommand[] {
  let current: Application | undefined
  const app = (): Application => {
    if (current === undefined)
      throw new Error('The app is only available while an activity command runs.')
    return current
  }
  return build(app).map(
    (command): AnyCommand => ({
      ...command,
      async run(ctx) {
        const loaded = await deps.load(ctx.requireProject().root)
        try {
          await loaded.boot()
          current = loaded
          return await runWithoutTenant(`node strut ${command.name}`, () => command.run(ctx))
        } finally {
          current = undefined
          // A failed or half-finished boot may hold connections too (framework releaseApp).
          if (loaded.state === 'booted' || loaded.state === 'failed' || loaded.state === 'booting')
            await loaded.shutdown().catch(() => undefined)
        }
      },
    }),
  )
}

/** The recorder, or a clear error when the activity log is switched off (nothing is bound). */
function recorderOf(app: Application): ActivityRecorder {
  if (!app.container.has(ActivityRecorderToken))
    throw new CliError('activity_log_disabled', {
      exitCode: EXIT.FAILURE,
      params: {
        detail:
          'The activity log is switched off, so there is nothing to prune.\n  → Set ACTIVITY_LOG_ENABLED=true in .env (or enabled: true in config/activity.ts), then run the command again.',
      },
    })
  return app.make(ActivityRecorderToken)
}

/**
 * Every command of the package, each booting the app it runs in.
 *
 * @example
 * const names = cliCommands().map((c) => c.name) // ['activity:prune']
 */
export function cliCommands(deps: CliDeps = DEFAULT_DEPS): AnyCommand[] {
  return bootedCommands(
    (app) => [
      pruneCommand(
        () => recorderOf(app()),
        (work) => app().run(work),
      ),
    ],
    deps,
  )
}

const commands: AnyCommand[] = cliCommands()

export default commands
