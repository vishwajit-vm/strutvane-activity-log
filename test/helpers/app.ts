/**
 * Shared test setup: a real booted v2 `Application` with the activity log's provider, a real
 * database (SQLite through `node:sqlite`, or PGlite: real PostgreSQL in WebAssembly), the app's
 * migrations and the installer's own `activity_log` migration replayed through the framework's
 * real migration sandbox and run with its real migrator (so the tenant variant gets the ADR-0007
 * row-level-security policies on PostgreSQL), and `posts` routes that write through the ORM.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import {
  Application,
  type AuthUser,
  DatabaseConnectionToken,
  defineConfig,
  type HttpContext,
  type Policy,
  PolicyRegistryToken,
  ServiceProvider,
} from '@strutvane/framework'
import {
  type Actor,
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type LogFields,
  type Logger,
  type LogLevel,
} from '@strutvane/framework/contracts'
import { type Clock, ClockToken, HooksToken, LoggerToken } from '@strutvane/framework/core'
import {
  Connection,
  Model,
  pgliteDriver,
  registerSchema,
  replayInSandbox,
  runMigrations,
  runWithoutTenant,
  sql,
  sqliteDriver,
  unsafeRaw,
} from '@strutvane/framework/database'
import { afterEach } from 'vitest'
import { MIGRATION_FILE_NAME, migrationSource } from '../../src/install/stubs.ts'
import { ActivityLogServiceProvider } from '../../src/provider.ts'

/** A generated 32-byte key (never a fixed test value). */
export const APP_KEY: string = `base64:${randomBytes(32).toString('base64')}`

/** Tenant ids (the framework requires UUIDs). */
export const TENANT_A = '01937e2a-0000-7000-8000-00000000000a'
export const TENANT_B = '01937e2a-0000-7000-8000-00000000000b'

/** A logger that keeps every entry. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  /** Messages at one level. */
  messages(level: LogLevel): string[] {
    return this.entries.filter((e) => e.level === level).map((e) => e.message)
  }
}

/** A clock that only moves when told to. */
export class StepClock implements Clock {
  #now: number
  constructor(start: number = Date.UTC(2026, 11, 13, 10, 0, 0)) {
    this.#now = start
  }
  now(): number {
    return this.#now
  }
  advance(ms: number): void {
    this.#now += ms
  }
}

const temps: string[] = []
const cleanups: (() => Promise<void>)[] = []

/** A fresh temp folder, removed after the test. */
export function tempDir(prefix = 'activity-log-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

/** Run `fn` after the current test. */
export function onCleanup(fn: () => Promise<void>): void {
  cleanups.push(fn)
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** An actor for `call()`; `tenantId` becomes the request's tenant (the test hook below). */
export function actor(id: string, roles: readonly string[] = [], tenantId?: string): Actor {
  return {
    id,
    type: 'user',
    roles: [...roles],
    attrs: {},
    ...(tenantId === undefined ? {} : { tenantId }),
  } as Actor
}

/** A post row as the tests read it. */
export interface PostRow {
  readonly [column: string]: unknown
  save(): Promise<unknown>
  delete(): Promise<void>
  forceDelete(): Promise<void>
  restore(): Promise<unknown>
}

/** The model-class members the tests use (the registry types are the app's, not ours). */
export interface TestModel {
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<PostRow>
  find(key: unknown): Promise<PostRow | undefined>
  withTrashed(): { find(key: unknown): Promise<PostRow | undefined> }
  transaction<T>(work: () => Promise<T>): Promise<T>
}

type UntypedModel = (table: string, options?: Readonly<Record<string, unknown>>) => TestModel

/** `posts`: `secret_note` hidden by the model, `api_token` secret by its name. */
export const Post: TestModel = (Model as unknown as UntypedModel)('posts', {
  hidden: ['secret_note'],
})

/** `notes`: a global table in the tenancy variant. */
export const Note: TestModel = (Model as unknown as UntypedModel)('notes')

/** The default post policy: owners and admins view, admins restore; `limited` readers see `status` only. */
export const postPolicy: Policy<PostRow> = {
  view(user: AuthUser | null, post: PostRow): boolean {
    if (user === null) return false
    const roles = (user as Actor).roles
    return roles.includes('admin') || post['owner_id'] === String(user.id)
  },
  restore(user: AuthUser | null): boolean {
    return user !== null && (user as Actor).roles.includes('admin')
  },
  readableFields(user: AuthUser | null): readonly string[] | undefined {
    return user !== null && (user as Actor).roles.includes('limited') ? ['status'] : undefined
  },
}

/** The default feed policy: auditors read the feed. */
export const feedPolicy: Policy<unknown> = {
  viewAny(user: AuthUser | null): boolean {
    return user !== null && (user as Actor).roles.includes('auditor')
  },
}

const POSTS = (tenancy: boolean): string => `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('posts', (t) => {
      t.id()
${tenancy ? '      t.tenant()\n' : ''}      t.string('title')
      t.string('status').nullable()
      t.string('secret_note').nullable()
      t.string('api_token').nullable()
      t.string('email').nullable()
      t.string('owner_id').nullable()
      t.text('body').nullable()
      t.json('meta').nullable()
      t.timestamps()
      t.softDeletes()
    })
    schema.create('notes', (t) => {
      t.id()
      t.string('text')
    }${tenancy ? ', { global: true }' : ''})
  },
  down(schema) {
    schema.dropIfExists('notes')
    schema.dropIfExists('posts')
  },
})
`

/**
 * How long one migration replay may take in these tests. The framework's default is 10 s
 * (`DEFAULT_SANDBOX_TIMEOUT_MS`), which a fully loaded machine (several repos' gates running at
 * once) sometimes exceeds just starting the sandboxed Node process, failing the suite with
 * `SandboxError: Replaying the migrations took longer than 10000 ms`. Allow more, but stay under
 * the 60 s test timeout (vitest.config.ts) so a real hang still reports the replay error.
 */
const REPLAY_TIMEOUT_MS = 50_000

type Replay = Awaited<ReturnType<typeof replayInSandbox>>
const replays = new Map<boolean, Promise<{ replay: Replay; dir: string }>>()

/** The replayed migrations for a variant (the sandbox runs once per variant per file). */
function replayFor(tenancy: boolean): Promise<{ replay: Replay; dir: string }> {
  let found = replays.get(tenancy)
  if (found === undefined) {
    found = (async () => {
      const dir = mkdtempSync(join(tmpdir(), 'activity-log-migrations-'))
      writeFileSync(join(dir, '2026_01_01_000000_create_posts_table.ts'), POSTS(tenancy))
      writeFileSync(join(dir, MIGRATION_FILE_NAME), migrationSource(tenancy))
      try {
        return { replay: await replayInSandbox(dir, { timeoutMs: REPLAY_TIMEOUT_MS }), dir }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })()
    replays.set(tenancy, found)
  }
  return found
}

/** Database engines the suites run on. */
export type EngineName = 'sqlite' | 'pglite'

/** Options for {@link activityApp}. */
export interface ActivityAppOptions {
  readonly engine?: EngineName
  readonly tenancy?: boolean
  /** `config/activity.ts`; default records `posts` and `notes`. `null` for no config at all. */
  readonly settings?: Readonly<Record<string, unknown>> | null
  /** Policies registered explicitly (default: `Post` and `ActivityLog` above). */
  readonly policies?: Readonly<Record<string, Policy<never>>>
  /** Skip creating the tables. */
  readonly tables?: boolean
  /** Run as a non-owner role after migrating (PostgreSQL: row-level security applies). */
  readonly runtimeRole?: boolean
}

/** What {@link activityApp} returns. */
export interface ActivityApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly clock: StepClock
  readonly connection: Connection
  /** Call the app's API as `actor` (anonymous by default). */
  call(
    method: string,
    path: string,
    init?: { readonly actor?: Actor | null; readonly body?: unknown },
  ): Promise<Response>
  /** Call and parse JSON. */
  json(
    method: string,
    path: string,
    init?: { readonly actor?: Actor | null; readonly body?: unknown },
  ): Promise<{ status: number; body: Record<string, unknown> }>
  /** Every row of activity_log, oldest first, read as the owner (no tenant scope). */
  rows(): Promise<Record<string, unknown>[]>
}

const DEFAULT_SETTINGS = { models: { posts: {}, notes: {} } }

/** A real Application with the activity log provider, booted (APP_ENV=testing). */
export async function activityApp(options: ActivityAppOptions = {}): Promise<ActivityApp> {
  const tenancy = options.tenancy ?? false
  const engine = options.engine ?? 'sqlite'
  const basePath = tempDir('activity-log-app-')
  mkdirSync(join(basePath, 'storage', 'framework'), { recursive: true })
  mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
  const { replay } = await replayFor(tenancy)
  const connection =
    engine === 'sqlite'
      ? new Connection(sqliteDriver(':memory:'))
      : new Connection(pgliteDriver(await PGlite.create()))
  cleanups.push(() => connection.close())
  if (options.tables !== false) await runMigrations(connection, replay)
  if (options.runtimeRole === true && engine === 'pglite') {
    await runWithoutTenant('test setup', async () => {
      await connection.run(sql`CREATE ROLE app_runtime NOLOGIN`)
      await connection.run(sql`GRANT USAGE ON SCHEMA public TO app_runtime`)
      await connection.run(
        sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(
        sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(sql`SET ROLE app_runtime`)
    })
  }
  registerSchema({
    version: 1,
    tables: Object.fromEntries(replay.state.tables.map((table) => [table.name, table])),
  })
  const policies = options.policies ?? { Post: postPolicy, ActivityLog: feedPolicy }
  class TestProvider extends ServiceProvider {
    override boot(app: Application): void {
      // The auth package's job in a real app: the actor's tenant becomes the request's tenant.
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        (payload) => {
          const p = payload as HttpRequestHookPayload
          const tenantId = (p.actor as { tenantId?: string } | null)?.tenantId
          if (tenantId === undefined) return undefined
          return { ...p, tenant: { id: tenantId } } as HttpRequestHookPayload
        },
        { name: 'test.tenant' },
      )
      const registry = app.make(PolicyRegistryToken)
      for (const [name, policy] of Object.entries(policies)) registry.register({ name }, policy)
    }
  }
  const settings = options.settings === undefined ? DEFAULT_SETTINGS : options.settings
  const app = Application.configure({
    basePath,
    env: { APP_ENV: 'testing', APP_KEY, APP_URL: 'http://localhost' },
  })
    .withConfig({
      app: defineConfig(() => ({
        name: 'activity',
        env: 'testing',
        debug: false,
        url: 'http://localhost',
        key: APP_KEY,
      })),
      tenancy: defineConfig(() => ({ enabled: tenancy, column: 'tenant_id' })),
      ...(settings === null ? {} : { activity: defineConfig(() => settings) }),
    })
    .withProviders([ActivityLogServiceProvider, TestProvider])
    .withRouting({ api: postRoutes } as Parameters<
      ReturnType<typeof Application.configure>['withRouting']
    >[0])
    .create()
  const logger = new MemoryLogger()
  const clock = new StepClock()
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, clock)
  app.container.value(DatabaseConnectionToken, connection)
  await app.boot()
  cleanups.push(async () => {
    await app.shutdown()
  })
  const call: ActivityApp['call'] = (method, path, init = {}) => {
    const { actor: who = null, body } = init
    return app.handle(
      new Request(`http://localhost${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      }),
      { testing: { withoutCsrf: true, ...(who === null ? {} : { actor: who }) } },
    )
  }
  return {
    app,
    logger,
    clock,
    connection,
    call,
    async json(method, path, init) {
      const response = await call(method, path, init)
      const text = await response.text()
      return {
        status: response.status,
        body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
      }
    },
    async rows() {
      const result = await runWithoutTenant('test inspection', () =>
        connection.run(unsafeRaw('test inspection', sql`SELECT * FROM activity_log ORDER BY id`)),
      )
      return result.rows.map((row) => ({ ...row }))
    },
  }
}

/** `/api/t/<table>` routes writing through the ORM, as app code (or a ResourceController) would. */
function postRoutes(router: {
  post(path: string, action: (ctx: HttpContext) => Promise<Response>): unknown
  patch(path: string, action: (ctx: HttpContext) => Promise<Response>): unknown
  delete(path: string, action: (ctx: HttpContext) => Promise<Response>): unknown
}): void {
  const modelFor = (ctx: HttpContext): TestModel => (ctx.param('table') === 'notes' ? Note : Post)
  router.post('/t/{table}', async (ctx) => {
    const body = (await ctx.body()) as Record<string, unknown>
    const created = await modelFor(ctx).forceCreate(body)
    return Response.json({ id: created['id'] }, { status: 201 })
  })
  router.patch('/t/{table}/{id}', async (ctx) => {
    const body = (await ctx.body()) as Record<string, unknown>
    const model = modelFor(ctx)
    const row = await model.find(Number(ctx.param('id')))
    if (row === undefined) return Response.json({}, { status: 404 })
    await model.transaction(async () => {
      Object.assign(row, body)
      await row.save()
    })
    return Response.json({ ok: true })
  })
  router.delete('/t/{table}/{id}', async (ctx) => {
    const model = modelFor(ctx)
    const row = await model.withTrashed().find(Number(ctx.param('id')))
    if (row === undefined) return Response.json({}, { status: 404 })
    if (ctx.query.get('force') === '1') await row.forceDelete()
    else if (ctx.query.get('restore') === '1') await row.restore()
    else await row.delete()
    return new Response(null, { status: 204 })
  })
}
