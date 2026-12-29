# strutvane-activity-log

[![npm](https://img.shields.io/npm/v/@strutvane/activity-log)](https://www.npmjs.com/package/@strutvane/activity-log)

**npm:** [`@strutvane/activity-log`](https://www.npmjs.com/package/@strutvane/activity-log) · **Changelog:** [CHANGELOG.md](CHANGELOG.md) · **Docs:** [strutvane-docs.vercel.app](https://strutvane-docs.vercel.app/)

> **Status:** released on npm; each version's changes are listed in the [CHANGELOG](CHANGELOG.md). Design: [RFC.md](RFC.md).

**Activity log**: who changed what, and when, for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps. In the spirit of spatie/laravel-activitylog.

| | |
|---|---|
| Package | `@strutvane/activity-log` |
| Needs | `@strutvane/framework` ^0.4.0 or ^0.5.0 (peer dependency), Node 24.3+ |
| Docs | https://strutvane-docs.vercel.app/ |
| License | MIT |

## What it does

For the models you list, every create, update, delete and restore is written to one table, `activity_log`:

- **who** (the signed-in actor), **which tenant**, the **request id**, and **when**;
- **what changed**: the attributes, old → new;
- **redacted** before it is written: hidden and secret columns are never stored, and the keys you name (`email`, `phone` by default) are stored as `[REDACTED]`.

Your models don't change: the package listens to the framework's model events (`invoice.updated`, …), which every `save()`, `delete()` and `restore()` emits, from the generated API, your controllers, commands and jobs alike.

## Install

```bash
npm install @strutvane/activity-log
node strut install:activity-log
node strut migrate
```

With framework 0.5 or later, `node strut add activity-log` installs the package and runs its installer in one step.

The installer writes `config/activity.ts`, `app/policies/activity-log.policy.ts`, the `activity_log` migration (with a tenant column when your app has teams), the `ACTIVITY_LOG_*` keys in `.env` and `.env.example`, and lists the provider in `bootstrap/providers.ts`.

## Choose what to record

```ts
// config/activity.ts
models: {
  invoices: { only: ['status', 'total', 'customer_id'] }, // opt-in allow-list: nothing else is stored
  customers: { except: ['notes'] },
  contracts: { events: ['updated', 'deleted'] },
},
redact: ['email', 'phone', 'iban'],   // stored as [REDACTED] (the fact that they changed is kept)
retentionDays: 365,                   // ACTIVITY_LOG_RETENTION_DAYS; 0 keeps everything
```

An update that only touches ignored or hidden columns (`updated_at`, `password`) writes nothing.

## Log your own activity

```ts
import { activity } from '@strutvane/activity-log'

await activity('invoice.sent', {
  subject: invoice,                       // a model instance, or { type: 'invoices', id: 42 }
  properties: { channel: 'email' },      // redacted like attributes
  description: 'Sent to the billing contact',
  log: 'billing',                         // optional; default 'default'
})
```

Inside a `transaction(…)`, the entry is written in that transaction and rolled back with it.

## Read it

| Request | Who may | Answer |
|---|---|---|
| `GET /api/activity/{table}/{id}` | whoever the model's policy lets `view` that record | the record's history, newest first |
| `GET /api/activity` | whoever `app/policies/activity-log.policy.ts` lets `viewAny` (nobody until you say) | the feed |

```text
GET /api/activity/invoices/42
{ "data": [ { "id": "18", "event": "updated", "causer": { "type": "user", "id": "7" },
              "changes": { "status": { "old": "draft", "new": "sent" } },
              "request_id": "…", "logged_at": "2026-12-13T10:00:00.000Z" } ],
  "next_cursor": null }

GET /api/activity?subject_type=invoices&event=updated&causer_id=7&since=2026-12-01&limit=50
```

- **Deny by default.** A record you may not view, a missing one, another tenant's and an unlisted table all answer the same `404 activity_log_not_found`. Guests get `401`, readers without the feed grant `403 activity_log_forbidden`.
- **Field rules apply.** If the model's policy has `readableFields(user)`, changes to other fields are left out (and so are a custom entry's other properties and its description).
- **Trashed records** need the policy's `restore` as well as `view`.
- **Tenant-scoped.** Every read and write is limited to the request's tenant by the ORM and, on PostgreSQL, by row-level security.
- **Strict queries.** Unknown or repeated parameters, bad cursors and bad dates are `400 activity_log_invalid_query`. Filters: `subject_type`, `subject_id`, `causer_id`, `event`, `log`, `since`, `until` (ISO 8601 or epoch ms), `cursor`, `limit` (1–100).

Grant the feed:

```ts
// app/policies/activity-log.policy.ts
export default class ActivityLogPolicy {
  viewAny(user: AuthUser | null): boolean {
    // With teams, check the role in the current team.
    return user !== null && user.roles.includes('auditor')
  }
}
```

## Retention

Entries older than `retentionDays` are deleted per tenant as new ones are written (at most once an hour), and by `node strut activity:prune [--days=N] [--tenant=<uuid>]`, which the package schedules daily. On PostgreSQL with teams, row-level security hides other tenants from the app's database role, so name tenants with `--tenant` there.

## Limits in 0.1 (see RFC §3 and §9)

- Entries are written **after** the change commits (the framework's model events are after-commit), so a crash between the two can lose an entry.
- Old values come from the log's previous entry for the record; for rows older than the log, `old` is absent and the entry says `"old_known": false`.
- Mass updates (`Post.where(…)`) emit no model events, so they aren't recorded (as in Laravel).
- With teams, changes to global (shared) tables are not recorded.
- No UI yet, and no tamper-evident hash chain (RFC §10).

## Development

```bash
npm ci
npm run ci   # Biome, tsc, Vitest with coverage, tsdown
```

Tests run without Docker: SQLite and PGlite in process, with migrations replayed through the framework's sandbox.
