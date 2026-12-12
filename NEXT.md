# NEXT: `feat/activity-log-0.1`

Branch: `feat/activity-log-0.1` (from `origin/main`, which held only README and LICENSE).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- RFC.md: design, framework gaps (9 §), no hash chain in 0.1 (§10), threat model.
- Capture through the ORM's model events (verified on framework 0.4.2: they fire on the v2 path with tenant, actor, request id).
- Redaction, allow/deny lists, old values from the previous snapshot, per-record serialization, pruning on write.
- `activity()` custom entries.
- Read API (`app.addRoutes`): record history (subject policy `view`, same 404 for anything hidden) and feed (`ActivityLog` `viewAny`), readable fields, strict query parsing, cursor paging.
- `activity:prune` (scheduled daily), installer (tenancy detection, AppPatcher), README.
- Tests: SQLite + PGlite, RLS with a non-owner role on PGlite, attack-style suites, fuzzed parsers, type tests.

- Security review (security-reviewer agent): 0 critical, 0 high; the medium and low findings fixed in c628364 and the follow-up commit, each with a regression test (see RFC §5, §6, §11). A re-review confirmed the fixes; one documented 0.1 limit remains (RFC §9 gap 6).

## Results (agent-reported, not yet re-run by the coordinator)
- `npm run ci` 3x green at c641198 (113 tests) and at c628364 (119 tests); re-run 3x after the follow-up commit (see the final report).
- Coverage after the follow-up: statements 97.2, branches 94.5.

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).

## Not done / follow-ups
- No MySQL / server-Postgres runs (no Docker used): the ORM and migrations are the framework's own, covered there.
- Add a `strutvane-activity-log` target to strutvane-tooling `manifest.json`.
- Port RFC.md to the hub.
- UI (History tab, Activity page) after ui's detail-tab registry.
