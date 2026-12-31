/**
 * The installer's `config/tenancy.ts` reader. 0.1.x only knew `enabled: true`; the installer
 * writes the file as JSON-style data (`"enabled": true`), so teams apps got a table without the
 * tenant column, which the ORM refuses (`tenant_scope_missing`). Same rules as the framework's
 * shared reader (framework#151).
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { installTenancy, tenancyFromSource } from '../src/install/tenancy.ts'

/** What create-strutvane 0.5.7 writes for `--teams`. */
const INSTALLER_TEAMS = `// Teams: each customer company sees only its own data.
// "resolver": how a request picks its team (the in-app team switcher, or the subdomain).
export default {
  "enabled": true,
  "column": "team_id",
  "resolver": "switcher"
}
`

const fsOf = (files: Readonly<Record<string, string>>) => ({
  exists: async (path: string) => Object.hasOwn(files, path),
  read: async (path: string) => files[path] ?? '',
})

describe('tenancyFromSource', () => {
  it('reads the JSON-style file the installer writes', () => {
    expect(tenancyFromSource(INSTALLER_TEAMS)).toEqual({ tenancy: true, column: 'team_id' })
  })

  it('reads bare and quoted keys alike', () => {
    for (const key of ['enabled', '"enabled"', "'enabled'", '`enabled`'])
      expect(tenancyFromSource(`export default { ${key}: true }`).tenancy, key).toBe(true)
  })

  it('is off for false, comments, computed values and longer keys', () => {
    for (const source of [
      'export default { "enabled": false }',
      '// "enabled": true\nexport default { enabled: false }',
      '/* enabled: true */ export default {}',
      "export default { enabled: env('TEAMS') }",
      'export default { isEnabled: true, "teamsEnabled": true }',
      '',
    ])
      expect(tenancyFromSource(source).tenancy, source).toBe(false)
  })

  it('never returns a column that is not a plain lowercase identifier', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (text) => {
        const { column } = tenancyFromSource(`export default { enabled: true, column: ${text} }`)
        expect(column).toMatch(/^[a-z_][a-z0-9_]{0,62}$/)
      }),
    )
  })
})

describe('installTenancy', () => {
  it('an answer wins and keeps the file’s column; without one the file decides', async () => {
    const fs = fsOf({ 'config/tenancy.ts': INSTALLER_TEAMS })
    expect(await installTenancy({ fs, answers: {} })).toEqual({ tenancy: true, column: 'team_id' })
    expect(await installTenancy({ fs, answers: { tenancy: false } })).toEqual({
      tenancy: false,
      column: 'team_id',
    })
    expect(await installTenancy({ fs: fsOf({}), answers: {} })).toEqual({
      tenancy: false,
      column: 'tenant_id',
    })
    expect(await installTenancy({ fs: fsOf({}), answers: { tenancy: true } })).toEqual({
      tenancy: true,
      column: 'tenant_id',
    })
  })
})
