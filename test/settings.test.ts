/**
 * `config/activity.ts` validation and the name rules: defaults, every refusal names its setting,
 * and model names derived the way the framework names models.
 */
import { describe, expect, it } from 'vitest'
import { isAttributeName, keyText, modelNameFor } from '../src/names.ts'
import { resolveSettings } from '../src/settings.ts'

describe('resolveSettings', () => {
  it('fills in the defaults', () => {
    expect(resolveSettings(undefined)).toEqual({
      enabled: true,
      path: '/api/activity',
      routes: true,
      models: {},
      redact: ['email', 'phone'],
      ignore: ['created_at', 'updated_at', 'deleted_at'],
      retentionDays: 365,
      pruneEveryMinutes: 60,
      defaultLog: 'default',
    })
    expect(resolveSettings(null).models).toEqual({})
  })

  it('resolves models, with derived names, lists and events', () => {
    const settings = resolveSettings({
      models: {
        invoices: {
          only: ['status', 'total', 'status'],
          except: ['notes'],
          events: ['updated', 'updated'],
        },
        order_lines: true,
        categories: { model: 'Category2' },
      },
      redact: ['salary'],
      ignore: [],
      retentionDays: 0,
      pruneEveryMinutes: 5,
      defaultLog: 'audit',
      path: '/api/audit-trail',
      routes: false,
      enabled: false,
    })
    expect(settings.models['invoices']).toEqual({
      model: 'Invoice',
      only: ['status', 'total'],
      except: ['notes'],
      events: ['updated'],
    })
    expect(settings.models['order_lines']?.model).toBe('OrderLine')
    expect(settings.models['order_lines']?.events).toEqual([
      'created',
      'updated',
      'deleted',
      'restored',
    ])
    expect(settings.models['categories']?.model).toBe('Category2')
    expect(settings).toMatchObject({
      retentionDays: 0,
      defaultLog: 'audit',
      routes: false,
      enabled: false,
    })
  })

  it.each([
    ['not an object', 'x', /config\/activity\.ts must be an object/],
    ['an unknown key', { exept: [] }, /unknown setting "exept"/],
    ['a bad table', { models: { 'Posts;--': {} } }, /not a table name/],
    ['itself', { models: { activity_log: {} } }, /may not list activity_log/],
    [
      'a bad model option',
      { models: { posts: { onl: [] } } },
      /models\.posts has an unknown setting "onl"/,
    ],
    ['an empty only', { models: { posts: { only: [] } } }, /only is empty/],
    ['a bad attribute', { models: { posts: { except: ['__proto__'] } } }, /not an attribute name/],
    ['a non-list', { models: { posts: { except: 'x' } } }, /must be a list/],
    ['a bad event', { models: { posts: { events: ['saved'] } } }, /events may only hold/],
    ['no events', { models: { posts: { events: [] } } }, /non-empty list/],
    ['a bad model name', { models: { posts: { model: '../x' } } }, /PascalCase/],
    ['a bad path', { path: '/api/../x' }, /path must be/],
    ['a relative path', { path: 'api' }, /path must be/],
    ['a bad redact key', { redact: ['a b'] }, /not a key name/],
    ['redact not a list', { redact: 'email' }, /must be a list of key names/],
    ['a bad number', { retentionDays: -1 }, /retentionDays must be a whole number/],
    ['a fraction', { pruneEveryMinutes: 1.5 }, /pruneEveryMinutes/],
    ['a bad boolean', { enabled: 'yes' }, /enabled must be true or false/],
    ['a bad log', { defaultLog: 'Main Log' }, /defaultLog/],
    ['models not an object', { models: [] }, /models must be an object/],
  ])('refuses %s', (_label, raw, message) => {
    expect(() => resolveSettings(raw)).toThrow(message)
    try {
      resolveSettings(raw)
    } catch (error) {
      expect(error).toMatchObject({ code: 'activity_log_invalid_config', status: 500 })
    }
  })

  it('keeps an unsafe key out of its own error message', () => {
    expect(() => resolveSettings({ '<script>': 1 })).toThrow(/"\?script\?"/)
  })
})

describe('names', () => {
  it('derives model names like the framework', () => {
    expect(modelNameFor('posts')).toBe('Post')
    expect(modelNameFor('order_lines')).toBe('OrderLine')
    expect(modelNameFor('categories')).toBe('Category')
    expect(modelNameFor('addresses')).toBe('Address')
    expect(modelNameFor('boxes')).toBe('Box')
    expect(modelNameFor('status')).toBe('Status')
    expect(modelNameFor('news')).toBe('New')
    expect(modelNameFor('staff')).toBe('Staff')
  })

  it('accepts identifiers only as attribute names', () => {
    expect(isAttributeName('total_cents')).toBe(true)
    for (const bad of [
      '__proto__',
      'constructor',
      'prototype',
      'a-b',
      '1a',
      'a b',
      '',
      'x'.repeat(65),
    ])
      expect(isAttributeName(bad)).toBe(false)
  })

  it('turns keys into text only when they are plain', () => {
    expect(keyText(42)).toBe('42')
    expect(keyText(10n)).toBe('10')
    expect(keyText('01937e2a-0000-7000-8000-00000000000a')).toBe(
      '01937e2a-0000-7000-8000-00000000000a',
    )
    expect(keyText(1.5)).toBeUndefined()
    expect(keyText('a/b')).toBeUndefined()
    expect(keyText({})).toBeUndefined()
  })
})
