/**
 * The provider in a real booted Application: settings at boot (invalid config fails the boot,
 * naming the setting), switched off, no models, routes off, the prune command and its schedule.
 */
import { describe, expect, it } from 'vitest'
import { ActivityRecorderToken } from '../src/tokens.ts'
import { activityApp, actor } from './helpers/app.ts'

type PruneCommand = {
  run(ctx: unknown): Promise<{ data: { deleted: number } }>
}

function pruneOf(fx: Awaited<ReturnType<typeof activityApp>>): {
  run: (flags: Record<string, unknown>) => Promise<{ data: { deleted: number } }>
  lines: string[]
} {
  const command = fx.app.commands.find((c) => c.name === 'activity:prune') as
    | PruneCommand
    | undefined
  if (command === undefined) throw new Error('activity:prune is not registered')
  const lines: string[] = []
  return {
    lines,
    run: (flags) => command.run({ flags, out: { success: (line: string) => lines.push(line) } }),
  }
}

describe('provider', () => {
  it('fails the boot on an invalid config, naming the setting', async () => {
    await expect(
      activityApp({ settings: { models: { posts: { exept: ['x'] } } } }),
    ).rejects.toThrow(/models\.posts has an unknown setting "exept"/)
  })

  it('switched off: no recorder, no routes, nothing recorded', async () => {
    const fx = await activityApp({ settings: { enabled: false, models: { posts: {} } } })
    expect(fx.app.container.has(ActivityRecorderToken)).toBe(false)
    await fx.call('POST', '/api/t/posts', { actor: actor('7'), body: { title: 'x' } })
    expect(await fx.rows()).toEqual([])
    expect((await fx.call('GET', '/api/activity', { actor: actor('9', ['auditor']) })).status).toBe(
      404,
    )
    expect(fx.app.commands.some((c) => c.name === 'activity:prune')).toBe(false)
  })

  it('warns once when no model is listed, and still serves custom entries', async () => {
    const fx = await activityApp({ settings: null })
    expect(fx.logger.messages('warn')).toContain('activity-log: no model is recorded')
    expect((await fx.call('GET', '/api/activity', { actor: actor('9', ['auditor']) })).status).toBe(
      200,
    )
  })

  it('can record without serving the API', async () => {
    const fx = await activityApp({ settings: { models: { posts: {} }, routes: false } })
    await fx.call('POST', '/api/t/posts', { actor: actor('7'), body: { title: 'x' } })
    expect(await fx.rows()).toHaveLength(1)
    expect((await fx.call('GET', '/api/activity', { actor: actor('9', ['auditor']) })).status).toBe(
      404,
    )
  })

  it('mounts the API at a custom path', async () => {
    const fx = await activityApp({ settings: { models: { posts: {} }, path: '/api/audit' } })
    expect((await fx.call('GET', '/api/audit', { actor: actor('9', ['auditor']) })).status).toBe(
      200,
    )
  })
})

describe('activity:prune', () => {
  it('deletes entries older than the retention, or --days', async () => {
    const fx = await activityApp({ settings: { models: { posts: {} }, retentionDays: 30 } })
    await fx.call('POST', '/api/t/posts', { actor: actor('7'), body: { title: 'a' } })
    fx.clock.advance(10 * 86_400_000)
    await fx.call('POST', '/api/t/posts', { actor: actor('7'), body: { title: 'b' } })
    const prune = pruneOf(fx)
    expect(await prune.run({})).toEqual({ data: { deleted: 0 } })
    expect(await prune.run({ days: '5' })).toEqual({ data: { deleted: 1 } })
    expect(prune.lines).toEqual([
      'Deleted 0 activity log entries.',
      'Deleted 1 activity log entry.',
    ])
    expect(await fx.rows()).toHaveLength(1)
  })

  it('refuses bad flags', async () => {
    const fx = await activityApp()
    const prune = pruneOf(fx)
    await expect(prune.run({ days: '0' })).rejects.toMatchObject({
      code: 'activity_log_invalid_config',
    })
    await expect(prune.run({ days: '1; DROP TABLE' })).rejects.toMatchObject({
      code: 'activity_log_invalid_config',
    })
    await expect(prune.run({ tenant: ['not-a-uuid'] })).rejects.toMatchObject({
      code: 'activity_log_invalid_config',
    })
    await expect(prune.run({ tenant: 'still-not' })).rejects.toMatchObject({
      code: 'activity_log_invalid_config',
    })
  })

  it('is scheduled daily', async () => {
    const fx = await activityApp()
    const commands: { name: string; daily: boolean }[] = []
    const schedule = {
      command(name: string) {
        const entry = { name, daily: false }
        commands.push(entry)
        return {
          daily() {
            entry.daily = true
            return this
          },
        }
      },
    }
    for (const definition of fx.app.schedules) definition(schedule as never, {} as never)
    expect(commands).toEqual([{ name: 'activity:prune', daily: true }])
  })
})
