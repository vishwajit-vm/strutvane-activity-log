# @strutvane/activity-log

## 0.1.5

### Patch Changes

- 4d9c39c: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.1.4

### Patch Changes

- 7d8c8a0: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.

## 0.1.3

### Patch Changes

- 0598552: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.4.0 || ^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.2

### Patch Changes

- 9675e37: Teams apps: the installer now recognises the JSON-style `config/tenancy.ts` that create-strutvane writes (`"enabled": true`), so `activity_log` gets the tenant column. 0.1.x missed it and wrote a table without one, and the ORM refused every read and write on it inside a team (`tenant_scope_missing`, answered as `503 activity_log_unavailable`) (#14).
  
  If you installed 0.1.x in a teams app, `activity_log` has no tenant column and is empty, because nothing could be recorded. Add a migration that drops it, and create it again the way the fixed installer writes it, with `t.tenant('<your tenant column>')` and the tenant first in each index. Or, on a fresh database, delete the old migration and run `node strut add activity-log` again.

## 0.1.1

### Patch Changes

- 322b133: `node strut activity:prune` no longer answers "Unknown command", and the daily scheduled prune now runs. The CLI only finds package commands through `strutvane.commands` in package.json, which was missing. The package now ships that module; the command boots the app it runs in and shuts it down afterwards, and says how to switch the activity log on when it is off. A test compares the commands with every one the README, the code and the schedule name, so they can't drift apart again.

## 0.1.0

### Minor Changes

- 351ac76: First release of `@strutvane/activity-log`, per-record change history for `@strutvane/framework` 0.4 in the spirit of spatie/laravel-activitylog. For the models listed in `config/activity.ts` it records created, updated, deleted and restored events with the actor, the tenant, the request id and the changed attributes (old → new), redacted at record time (hidden columns and secrets are never stored; an opt-in allow-list per model). `activity()` adds custom entries. Two read-only JSON endpoints serve a record's history (the subject's policy `view`) and a feed (`viewAny` on `ActivityLog`), deny by default and tenant-scoped (row-level security on PostgreSQL). Entries are pruned after `retentionDays`. `node strut install:activity-log` writes the config, the feed policy, the migration, the env keys and the provider.
