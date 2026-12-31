---
'@strutvane/activity-log': patch
---

Teams apps: the installer now recognises the JSON-style `config/tenancy.ts` that create-strutvane writes (`"enabled": true`), so `activity_log` gets the tenant column. 0.1.x missed it and wrote a table without one, and the ORM refused every read and write on it inside a team (`tenant_scope_missing`, answered as `503 activity_log_unavailable`) (#14).

If you installed 0.1.x in a teams app, `activity_log` has no tenant column and is empty, because nothing could be recorded. Add a migration that drops it, and create it again the way the fixed installer writes it, with `t.tenant('<your tenant column>')` and the tenant first in each index. Or, on a fresh database, delete the old migration and run `node strut add activity-log` again.
