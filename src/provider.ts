/**
 * `@strutvane/activity-log/provider`: wires the activity log into an app. The installer lists
 * {@link ActivityLogServiceProvider} in `bootstrap/providers.ts`.
 *
 * It connects to the app only through the framework's public seams (integration map):
 *
 * - **Domain events:** the ORM's model events (`invoice.created`, `.updated`, `.deleted`,
 *   `.restored`) on `EventBusToken`, for the tables in `config/activity.ts` (RFC §3).
 * - **HTTP:** the read API, added with `app.addRoutes` under `path` in the `api` middleware group.
 * - **Container tokens:** `EventBusToken`, `PolicyRegistryToken`, `LoggerToken`, `ClockToken`; its
 *   own `ActivityRecorderToken`.
 * - **Console:** `activity:prune`, scheduled daily.
 *
 * Failure scenarios:
 * - **Invalid `config/activity.ts`:** the boot fails naming the setting. An audit trail that
 *   quietly records the wrong thing (or nothing) is worse than an app that doesn't start.
 * - **`enabled: false`:** nothing is listened to or served; `activity()` returns `false`.
 * - **No models listed:** one warning at boot; `activity()` and the API still work.
 * - **Table missing** (migration not run): writes are logged (at most once a minute) and the API
 *   answers `503 activity_log_unavailable`; the app's own writes are unaffected.
 *
 * @module
 */
import { type Application, PolicyRegistryToken, ServiceProvider } from '@strutvane/framework'
import { ClockToken, EventBusToken, LoggerToken } from '@strutvane/framework/core'
import { markDisabled } from './activity.ts'
import { pruneCommand } from './commands.ts'
import { createHandlers } from './http/handlers.ts'
import { ActivityRecorder } from './recorder.ts'
import { createRedactor } from './redact.ts'
import { type ActivitySettings, CONFIG_KEY, resolveSettings } from './settings.ts'
import { ActivityStore } from './store.ts'
import { ActivityRecorderToken } from './tokens.ts'

export { ACTIVITY_LOG_TARGET } from './policy.ts'
export { ActivityRecorderToken } from './tokens.ts'

/**
 * The service provider (see the module docs).
 *
 * @example
 * // bootstrap/providers.ts
 * const providers: readonly AnyProvider[] = [AppServiceProvider, ActivityLogServiceProvider]
 */
export class ActivityLogServiceProvider extends ServiceProvider {
  #settings: ActivitySettings | undefined
  #recorder: ActivityRecorder | undefined
  #stop: (() => void) | undefined

  /** The recorder this provider started, when the log is enabled (after `boot()`). */
  get recorder(): ActivityRecorder | undefined {
    return this.#recorder
  }

  /** The resolved settings (after `register()`). */
  get settings(): ActivitySettings | undefined {
    return this.#settings
  }

  override register(app: Application): void {
    const repository = app.configRepository
    const settings = resolveSettings(
      repository.has(CONFIG_KEY) ? repository.get(CONFIG_KEY) : undefined,
    )
    this.#settings = settings
    if (!settings.enabled) return
    const recorder = (): ActivityRecorder => app.make(ActivityRecorderToken)
    if (settings.routes) {
      const store = new ActivityStore()
      // Resolved on first use: the logger and policies are bound by the time a request arrives.
      let handlers: ReturnType<typeof createHandlers> | undefined
      const ready = (): ReturnType<typeof createHandlers> => {
        handlers ??= createHandlers({
          settings,
          store,
          policies: () => app.make(PolicyRegistryToken),
          logger: app.make(LoggerToken).child({ module: 'activity-log' }),
        })
        return handlers
      }
      app.addRoutes(
        (router) => {
          router.get('/', (ctx) => ready().feed(ctx)).name('activity.index')
          router
            .get('/{subjectType}/{subjectId}', (ctx) => ready().history(ctx))
            .name('activity.show')
        },
        { prefix: settings.path, group: 'api' },
      )
    }
    app.addCommand(pruneCommand(recorder, (work) => app.run(work)))
    app.addSchedule((schedule) => {
      schedule.command('activity:prune').daily()
    })
  }

  override boot(app: Application): void {
    const settings = this.#settings ?? resolveSettings(undefined)
    const container = app.container
    if (!settings.enabled) {
      markDisabled(container)
      return
    }
    const logger = container.make(LoggerToken).child({ module: 'activity-log' })
    if (Object.keys(settings.models).length === 0)
      logger.warn('activity-log: no model is recorded', {
        hint: 'List tables under models in config/activity.ts, for example models: { invoices: {} }.',
      })
    const clock = container.make(ClockToken)
    const recorder = new ActivityRecorder({
      settings,
      store: new ActivityStore(),
      logger,
      now: () => clock.now(),
      tenantColumn: tenantColumnOf(app),
      redactor: createRedactor({ extraKeys: settings.redact }),
    })
    this.#recorder = recorder
    container.value(ActivityRecorderToken, recorder)
    this.#stop = recorder.attach(container.make(EventBusToken))
  }

  override shutdown(): void {
    this.#stop?.()
    this.#stop = undefined
    this.#recorder = undefined
  }
}

export default ActivityLogServiceProvider

/**
 * The app's tenant column when tenancy is on (`config/tenancy.ts`), so it is never stored as an
 * attribute. The ORM's own `tenantColumn()` is internal on 0.4.2 (RFC §9 gap 7).
 */
function tenantColumnOf(app: Application): string | undefined {
  const repository = app.configRepository
  const tenancy: unknown = repository.has('tenancy') ? repository.get('tenancy') : undefined
  if (typeof tenancy !== 'object' || tenancy === null) return undefined
  const { enabled, column } = tenancy as { readonly enabled?: unknown; readonly column?: unknown }
  if (enabled !== true) return undefined
  return typeof column === 'string' && column !== '' ? column : 'tenant_id'
}
