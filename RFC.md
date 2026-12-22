# RFC (draft): `@strutvane/activity-log` 0.1, per-record change history

- **Status:** Draft, written with the 0.1 implementation (branch `feat/activity-log-0.1`). The coordinator ports it to the hub as the next free RFC number.
- **Created:** 2026-12-13
- **Affects:** new add-on `@strutvane/activity-log` only. No framework change; the framework gaps it found are listed in §9.
- **Blueprint:** hub package checklist item 18 ("per-record change history, activity feed, audit explorer"), `docs/research/2026-11-14-package-catalogue-v2.md` §18 and C9, `docs/07-package-auth.md` §7 (audit logging), `docs/18-v2-blueprint.md` row 27.
- **Related:** ADR-0007 (tenancy and RLS), ADR-0008 (policy semantics), ADR-0022 (logging and redaction), RFC-0003 (problem codes), integration map §2–6.

## 1. Summary

spatie/laravel-activitylog for Strutvane: "who changed this invoice, and from what to what?" For the models an app lists, every create, update, delete and restore is written to one table, `activity_log`, with the actor, the tenant, the request id and the changed attributes (old → new), redacted. App code adds its own entries with `activity()`. Two read-only JSON endpoints serve the history of one record and a feed, authorized through the app's policies and scoped to the request's tenant.

```ts
// config/activity.ts (written by the installer)
models: { invoices: { only: ['status', 'total', 'customer_id'] }, customers: {} }  // never activity_log itself
```

```ts
await activity('invoice.sent', { subject: invoice, properties: { to: 'billing' } })
```

```text
GET /api/activity/invoices/42        → { data: [ { event: 'updated', changes: { status: { old: 'draft', new: 'sent' } }, … } ], next_cursor }
GET /api/activity?subject_type=invoices&event=updated&since=…   → the feed
```

Its defaults are the ones that make an audit trail trustworthy and hard to leak from: secrets are never stored, values the app names are hidden, reads are **denied by default**, every read is **tenant-scoped** (the ORM's scope, plus row-level security on PostgreSQL), and the table is **bounded** by a retention period.

## 2. Scope of 0.1

| In | How |
|---|---|
| `created`, `updated`, `deleted` (soft and hard), `restored` on the models listed in `config/activity.ts` | the ORM's model events (§3) |
| actor (`causer_type`, `causer_id`), tenant, request id, time | the domain event's `actor` and `tenantId`, `currentContext().requestId` |
| changed attributes, old → new | the event's `record` and `changed`, plus the previous entry's snapshot for "old" (§4) |
| an opt-in allow-list (`only`) and a deny-list (`except`) per model | `config/activity.ts` |
| redaction: hidden fields and secrets never stored | §5 |
| custom entries | `activity(event, { subject, properties, description, log })` |
| record history and feed endpoints | `app.addRoutes` under `/api/activity`, policies, tenant scope (§6) |
| retention and pruning | per-tenant pruning on write, `node strut activity:prune` daily (§7) |
| installer | `node strut install:activity-log` (§8) |

**Not in 0.1:** the UI (History tab, Activity page, explorer: they need ui's detail-tab registry, catalogue U2); mass updates and deletes (`Post.where(…)`: the ORM emits no events for them, exactly like Eloquent); a platform-wide (cross-tenant) explorer; read auditing; actor pseudonymisation on erasure (catalogue open question 8); a tamper-evident hash chain (§10).

## 3. How changes are captured without touching app models

The app's models stay as they are. The framework 0.4.2 offers three candidate seams; only one is usable:

| Seam | Verdict |
|---|---|
| **ORM model events** on `EventBusToken`: `<singular table>.created/.updated/.deleted/.restored`, emitted by `save()`, `delete()`, `forceDelete()` and `restore()` after the commit, with `{ table, model, key, record, changed?, soft? }`, the event's `tenantId` and `actor`, inside the request's context | **used.** Covers the generated API (`ResourceController` saves through the ORM), controllers, commands, jobs and seeders alike. Verified on 0.4.2 with a real v2 `Application`: the events arrive with the request id, the tenant and the actor (`test/capture.test.ts`). |
| `resource.onWrite` / `resource.afterCommit` hooks (with `previous`, inside the transaction) | **not usable:** only the v1 `createHttpApp` path runs them; the v2 `ResourceController` never does (framework issue #44 lists `resource.beforeWrite`; `resource.onWrite` and `resource.afterCommit` are in the same position). |
| `make:observer` observers | **not usable:** the stub says "attach the observer in a provider's boot()", but 0.4.2 has no API to attach one (§9). |

Consequences of the seam, stated plainly:

- **After commit, not in the same transaction.** The catalogue asks for "written in the same transaction as the change". The model events fire after COMMIT (and never for a rolled-back write), so an entry can't be phantom, but it can be **lost** if the process dies between the commit and the insert, or if the insert fails (logged as a warning, at most once a minute, with codes only). Closing that needs an in-transaction seam (§9, gap 1).
- **Old values are derived, not read.** The event carries the new row and the changed column names, not the old values. Each entry keeps a redacted snapshot of the record after the change; the old value of an attribute is the value in the previous entry's snapshot for the same record. When there is no previous entry (a row created before the log was installed), the change is recorded with `old` absent for those attributes and `old_known: false`. Writes to one record are serialized within a process, so the derivation is exact there; two **processes** updating the same record at the same moment can still see their events out of order (§9, gap 2 proposes `original` on the event payload).
- **Mass writes are not seen** (no model instance, no event), the same as Laravel.

## 4. What an entry holds

One table, `activity_log` (migration `create_activity_log_table`, written by the installer, `{ internal: true }`: no API resource, no screen):

| Column | |
|---|---|
| `id` | auto-increment: strict insert order per database (the history's order, and the cursor) |
| `tenant_id` | `t.tenant()` when the app has tenancy (§6), absent otherwise |
| `log_name` | `default`, or the `log` given to `activity()` |
| `event` | `created`, `updated`, `deleted`, `restored`, or a custom name (`invoice.sent`) |
| `subject_type`, `subject_id` | the table and key (`invoices`, `42`); null for an entry about nothing in particular |
| `causer_type`, `causer_id` | the actor stamp (`user`, `7`); null for the console, jobs without an actor and seeders |
| `request_id` | correlates with logs and the inspector |
| `description` | ≤ 255 characters, custom entries only |
| `properties` | JSON: `{ changes: { attr: { old?, new } }, old_known?, soft?, custom? }` |
| `snapshot` | JSON, `.hidden()`: the redacted record after the change (before it, for a delete); never served |
| `logged_at` | epoch milliseconds |

`updated` entries keep only the attributes that changed; a change to nothing loggable (only `updated_at`, or only hidden columns) writes nothing. `created` keeps every loggable attribute as `new`; `deleted` keeps every loggable attribute as `old`.

Bounds: strings are cut at 1,000 characters, nested values at depth 4 and 50 items, and `properties` at 16 KB serialized (over that, the values are replaced by `"[…]"` and the attribute names kept).

## 5. Redaction (always on)

Applied at record time, never only on the way out (the table outlives the request):

1. **Hidden columns are never seen:** the event's `record` is the model's `toJSON()`, which already drops the model's `hidden` list, every migration `.hidden()` / `.secret()` column and secret-looking names (`password`, `*_token`, `*_secret`). Their names are not stored either, even in `changed`.
2. **Sensitive keys** (the framework's `sensitiveKeyMatcher` over `DEFAULT_SENSITIVE_KEYS`, plus the app's `redact` list, default `['email', 'phone']`) keep the fact that they changed and lose the value: `{ old: '[REDACTED]', new: '[REDACTED]' }`, at any depth inside JSON columns.
3. **Free-text secrets** inside string values are replaced by `[REDACTED]`: `Bearer` credentials, credentials in URLs, JSON Web Tokens, PEM private keys, well-known API key shapes (`sk_live_…`, AWS key ids, GitHub and Slack tokens), and the value after a sensitive key (`password=…`; after `key:` the rest of the line; after an authorization scheme word, the credential too). A bare `Basic …` or `Token …` is *not* matched: this log stores business data, where "Basic plan" is a product. The framework doesn't export its own patterns yet (§9).
4. **Real columns only:** a model's `toJSON()` also carries loaded relations and counts (`customer`, `lines_count`); they belong to other models and their policies, so only the table's own columns (from the schema snapshot) are ever stored.
5. **Allow- and deny-lists:** `only` (opt-in per model: nothing else is ever stored) and `except`; `ignore` (default `updated_at`, `created_at`, `deleted_at`) and the tenant column are never attributes.
6. **Attribute names are data too:** only names matching `^[A-Za-z_][A-Za-z0-9_]{0,63}$` are kept, and `__proto__`, `constructor`, `prototype` are refused, so neither a JSON column nor `activity()` properties can inject keys that break a reader or pollute a prototype.

## 6. Reading: authorization and tenancy (deny by default)

Routes are added with `app.addRoutes(…, { prefix: '/api/activity', group: 'api' })` (path configurable), so they get the app's API middleware (CSRF for unsafe methods, rate limiting); they are GET only.

- **Record history** `GET /api/activity/{subjectType}/{subjectId}`: `subjectType` must be a table listed in `config/activity.ts`. The record is loaded through the ORM in the request's tenant (soft-deleted rows included) and the subject model's **policy** decides: `view(user, record)` through the framework's `PolicyRegistry` (explicit registration, else `app/policies/<model>.policy.ts`; the model name is `models.<table>.model`, default the singular PascalCase of the table). No policy, no `view`, a missing record, another tenant's record, an unlisted table, a request without a tenant and a key the engine can't compare all answer the **same 404** `activity_log_not_found`: a caller can't tell "not allowed" from "doesn't exist", nor which tables are recorded. (So a database outage while loading the subject is a 404 there too, logged as a warning at most once a minute; the feed answers `503 activity_log_unavailable`.) A hard-deleted record has no history page (nothing to authorize against): it is in the feed.
- **Feed** `GET /api/activity?subject_type=&subject_id=&causer_id=&event=&log=&since=&until=&cursor=&limit=`: needs `viewAny` on the policy target `ActivityLog` (`app/policies/activity-log.policy.ts`, or `registry.register({ name: 'ActivityLog' }, policy)`). Guests get `401 activity_log_unauthenticated`, everyone else without the grant `403 activity_log_forbidden`.
- **Field-level read rules** apply to both: when the subject's policy has `readableFields(user)` (and `before(user, 'view')` isn't `true`), changes to other attributes are left out of the answer, and so are a custom entry's properties outside the list and its free-text description, so the log never shows a value the policy hides on the record itself (`docs/07` §7).
- **Soft-deleted subjects:** their history needs `restore` as well as `view`, because the framework's own controllers bind trashed rows only for `restore`; a policy's `view` may be written with live rows in mind.
- **Tenancy:** in a tenancy app `activity_log` has `t.tenant()`, so the ORM's tenant scope applies to every read and write and, on PostgreSQL, the migration enables the ADR-0007 row-level-security policies (RESTRICTIVE, `FORCE`, `NULLIF(current_setting('app.tenant_id', true), '')::uuid`). A request without a tenant gets `403 activity_log_tenant_required` (0.1 has no platform explorer). A change to a global table (`{ global: true }`, no tenant column) is **not recorded** in a tenancy app (logged once per table): filing it under whichever tenant the request runs in would show that tenant's readers changes to rows that belong to others (a user of another team, for example), and a row without a tenant can't exist in a tenant table. An event naming a tenant other than the one the code runs in is dropped too. Recording global tables (in a platform log) is a follow-up.
- **Strict query parsing:** unknown parameters, malformed cursors, `limit` outside 1–100, dates that don't parse and names that don't match their patterns are `400 activity_log_invalid_query`; values reach SQL only as bound parameters through the ORM.
- **Problems** are RFC 9457 with lowercase `snake_case` codes from one catalog (`src/errors.ts`); messages never echo input.

## 7. Retention and pruning

`retentionDays` (default 365, `ACTIVITY_LOG_RETENTION_DAYS`; 0 keeps everything):

- **On write:** at most once an hour per tenant (per process), entries of that tenant older than the retention are deleted, in that tenant's scope (so it works under RLS).
- **`node strut activity:prune [--days=N] [--tenant=<uuid>…]`**, scheduled daily by the provider: deletes old entries of every tenant where the database lets it (SQLite, MySQL, no tenancy); on PostgreSQL with tenancy, RLS hides other tenants from the runtime role (by design, ADR-0007 rule 4), so the command prunes the tenants named with `--tenant` and the on-write pruning covers active tenants (§9, gap 4).

## 8. Installer

`node strut install:activity-log [--tenancy | --no-tenancy]`:

1. writes `config/activity.ts` (never overwriting yours) and `app/policies/activity-log.policy.ts` (a deny-all feed policy with instructions);
2. writes the migration `create_activity_log_table` (fixed name: installing twice never makes a second copy), with `t.tenant('<column>')` (the app's own tenant column) when `config/tenancy.ts` says `enabled: true` (or `--tenancy`); comments in that file are ignored;
3. adds `ACTIVITY_LOG_ENABLED=true` and `ACTIVITY_LOG_RETENTION_DAYS=365` to `.env` and `.env.example`;
4. lists `ActivityLogServiceProvider` in `bootstrap/providers.ts` and `activity` in `config/index.ts` through the devkit's `AppPatcher`.

Idempotent and order-independent. Uninstall removes the provider, the config-index entry and the env keys, and keeps the files and the table.

## 9. Framework gaps found (0.4.2)

| # | Gap | Effect on 0.1 | Proposed seam |
|---|---|---|---|
| 1 | No in-transaction model seam on the v2 path (`resource.onWrite`/`afterCommit` only run on v1, issue #44; no `saving`/`updating` events) | entries are written after commit, so a crash between commit and insert loses one | a `model.saving`/`model.writing` hook inside the write's transaction, or run `resource.onWrite` on v2 |
| 2 | Model events carry no old values | "old" is derived from the log's own snapshots; exact within a process, approximate across processes | `original` (the changed columns' previous values, redacted like `record`) on `ModelEventPayload` (catalogue F8) |
| 3 | `make:observer` writes observers but there is no API to attach one | n/a (events are used directly) | `Model.observe(observer)` mapping to the events |
| 4 | No tenant directory for maintenance under RLS | `activity:prune` can't enumerate tenants on PostgreSQL | a `TenantDirectory` token (the auth package lists teams) or a maintenance role pattern |
| 5 | `redactString` is not exported from `/core` | the free-text patterns are copied (as in inspector and queue-dashboard) | export it next to `sensitiveKeyMatcher` |
| 6 | No table → model class registry | history loads the subject through a generic `Model(table)` class on the default connection; a policy `view` that calls methods of the app's own class fails closed (404), and a model on another connection (`connection` option) is not supported for history in 0.1 | a model registry by table (the manifest already finds models through controllers) |
| 7 | `readableFieldsFor`, `tenantColumn` and the schema registry's `hasTable`/`tableColumns` are internal | small local equivalents (`src/policy.ts`); tenancy read from `config('tenancy')` | export them |
| 8 | Two `TenantRequiredError` classes: the package root exports the v1 repository's, the ORM throws its own | `instanceof` can't recognise the ORM's; matched by name and code (`isTenantRequired`) | export the ORM's from `/database`, or make the root export the same class |

## 10. Tamper evidence: not in 0.1 (decided)

A per-tenant hash chain (`hash = H(prev ‖ entry)`, `docs/07` §7) is **left out of 0.1**, for three reasons:

1. **It would prove less than it claims.** The main thing a chain proves is completeness (no entry removed). Entries are written after commit (§3), so a missing entry can also be a crash between commit and insert: the chain can't tell the two apart until there is an in-transaction seam (gap 1).
2. **It isn't cheap here.** A correct chain needs one writer per tenant at a time across processes (a locked chain-head row in every write's transaction), which serializes every audited write of a tenant; pruning then needs an anchor at the cut.
3. **Without external anchoring** a database administrator can rebuild a chain; an HMAC keyed from `APP_KEY` stops forging but not truncation.

What 0.1 does instead: the package itself never updates an entry (no update path exists), PostgreSQL apps get RLS, and the RFC keeps the chain as the first follow-up once gap 1 is closed (it then rides in the same transaction for free).

## 11. Threat model

| Threat | Mitigation | Tested by |
|---|---|---|
| **Cross-tenant read** (a tenant user asks for another tenant's history or feed) | tenant column + ORM scope on every query; RLS on PostgreSQL; the record is loaded in the caller's tenant, a miss is the same 404 | `test/http.test.ts` ("tenancy (attack-style)"), `test/rls.test.ts` (PGlite, non-owner role) |
| **Secrets in a change set** (`password`, tokens, API keys, `Bearer …` inside a note) | hidden columns never reach the event; key matcher + app `redact` list; free-text patterns; snapshot redacted the same way | `test/redact.test.ts`, `test/capture.test.ts` ("never stores a secret") |
| **Actor without permission** (no policy, policy denies, guest, wildcard admin of another tenant) | deny by default: no policy = no access; history = `view` on the live record; feed = `viewAny` on `ActivityLog`; same 404 for hidden history | `test/http.test.ts` ("record history", "feed") |
| **Injected attribute names / query injection** (`__proto__`, `a"; DROP`, unknown filters, bad cursors) | attribute-name pattern and refused names; strict query parser; bound parameters only | `test/redact.test.ts`, `test/query.test.ts` (fuzzed with fast-check) |
| **Values the policy hides** (field-level rules) | `readableFields` applied to every answer | `test/http.test.ts` ("applies the policy’s readable fields") |
| **Values of other models** (a loaded relation inside `toJSON()`), **global rows** shown to one tenant | real columns only; global tables not recorded in tenancy apps; events for another tenant dropped | `test/redact.test.ts` ("real columns only"), `test/capture.test.ts` ("tenancy") |
| **Self-amplification** (`activity_log` listed as a model) | refused by the settings | `test/settings.test.ts` |
| **Storage growth** | retention with per-tenant pruning on write and a daily command; per-entry size bounds; empty updates skipped | `test/capture.test.ts` ("retention on write"), `test/provider.test.ts` ("activity:prune"), `test/redact.test.ts` (bounds) |
| **Logging breaks the app** | listeners catch their own errors (rate-limited warning, codes only); the write the user made has already committed | `test/capture.test.ts` ("failure") |
| **Tampering** by someone with database write access | out of scope for 0.1 (§10); no update path in the package | — |
