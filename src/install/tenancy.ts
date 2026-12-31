/**
 * Does the app have teams, and which column holds each row's tenant? The installer asks before it
 * writes the migration: in a teams app a table without the tenant column is refused by the ORM's
 * tenant guard at runtime (`tenant_scope_missing`), so the add-on would record and serve nothing.
 *
 * Same rules as the framework's shared reader (`installTenancy` in `@strutvane/framework/devkit`,
 * framework#151), kept here because this package still supports framework 0.5, which doesn't
 * export it. TODO(https://github.com/vishwajit-vm/strutvane-framework/issues/151): use the
 * framework's `installTenancy` once 0.6 is this package's floor.
 *
 * - An explicit answer (`--tenancy` / `--no-tenancy`, a boolean) wins.
 * - Otherwise `config/tenancy.ts`, read as text and never run, saying `enabled: true`, with the key
 *   bare **or quoted**: the installer writes the file as JSON-style data (`"enabled": true`), and
 *   0.1.x only knew the bare form (the acceptance failure). Comments never count, a computed value
 *   counts as off.
 * - `column` names the tenant column (`tenant_id` when it names none); a value that is not a plain
 *   lowercase identifier is ignored, so it can never reach the generated migration.
 *
 * @module
 */

/** The tenant column `t.tenant()` uses when `config/tenancy.ts` names none. */
export const DEFAULT_TENANT_COLUMN = 'tenant_id'

const FILE = 'config/tenancy.ts'
// The key may be quoted (JSON-style) or bare; `(?<![\w$])` keeps `isEnabled: true` from matching.
const ENABLED = /(?<![\w$])["'`]?enabled["'`]?\s*:\s*(true|false)\b/
const COLUMN = /(?<![\w$])["'`]?column["'`]?\s*:\s*(["'`])([a-z_][a-z0-9_]{0,62})\1/

/**
 * What the installer needs to know: `tenancy` (build a tenant table?) and the tenant `column`.
 *
 * @example
 * const answer: InstallTenancy = { tenancy: true, column: 'tenant_id' }
 */
export interface InstallTenancy {
  readonly tenancy: boolean
  readonly column: string
}

/**
 * The text of a `config/tenancy.ts`, read: is tenancy on, and its column.
 *
 * @example
 * tenancyFromSource('export default { "enabled": true }') // { tenancy: true, column: 'tenant_id' }
 */
export function tenancyFromSource(source: string): InstallTenancy {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
  return {
    tenancy: ENABLED.exec(code)?.[1] === 'true',
    column: COLUMN.exec(code)?.[2] ?? DEFAULT_TENANT_COLUMN,
  }
}

/**
 * The tenancy to build for, from the install context: the `tenancy` answer, else the app's file.
 *
 * @example
 * const { tenancy, column } = await installTenancy(ctx)
 */
export async function installTenancy(context: {
  readonly fs: {
    exists(path: string): Promise<boolean>
    read(path: string): Promise<string>
  }
  readonly answers: Readonly<Record<string, unknown>>
}): Promise<InstallTenancy> {
  const fromFile = (await context.fs.exists(FILE))
    ? tenancyFromSource(await context.fs.read(FILE))
    : { tenancy: false, column: DEFAULT_TENANT_COLUMN }
  const answer = context.answers['tenancy']
  return typeof answer === 'boolean' ? { tenancy: answer, column: fromFile.column } : fromFile
}
