# @strutvane/activity-log

## 0.1.0

### Minor Changes

- 351ac76: First release of `@strutvane/activity-log`, per-record change history for `@strutvane/framework` 0.4 in the spirit of spatie/laravel-activitylog. For the models listed in `config/activity.ts` it records created, updated, deleted and restored events with the actor, the tenant, the request id and the changed attributes (old → new), redacted at record time (hidden columns and secrets are never stored; an opt-in allow-list per model). `activity()` adds custom entries. Two read-only JSON endpoints serve a record's history (the subject's policy `view`) and a feed (`viewAny` on `ActivityLog`), deny by default and tenant-scoped (row-level security on PostgreSQL). Entries are pruned after `retentionDays`. `node strut install:activity-log` writes the config, the feed policy, the migration, the env keys and the provider.
