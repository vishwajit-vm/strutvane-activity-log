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

## Framework 0.5.8 update (2026-12-23)
- devDependency `@strutvane/framework` 0.4.2 → 0.5.8 (npm `latest`); peer range, `strutvane.framework` and `strutvane.compat` widened to `^0.4.0 || ^0.5.0`. No source change was needed: no type error and no deprecation warning in the gate log (one load timeout, below). `^0.4.0` is kept because the code uses no 0.5-only API (it was gated on 0.4.2 at e6a07af); it is not re-gated against 0.4.x on this branch.
- `vitest.config.ts` `testTimeout` 30 s → 60 s (same as `hookTimeout`): with other gates sharing the CPU, the first PGlite RLS test (which boots PostgreSQL in WebAssembly and replays the migrations inside the test) timed out at 30 s in one run; nothing else failed. A load timeout, not a behaviour change.
- CI secrets scan (TruffleHog) flagged two example database URLs with a password in tests (`test/capture.test.ts`, `test/redact.test.ts`), added in c628364 without the `// trufflehog:ignore` marker. Both lines are marked now (the redact assertion moved its URL into a const so the marker stays on the same line after formatting). Because the scan reads every commit of a PR, the PR comes from the single-commit branch `feat/activity-log-0.1-fw058` (same tree as `feat/activity-log-0.1`, whose full history stays on GitHub).
- Lockfile: only the framework entry moved; every `resolved` URL is `https://registry.npmjs.org/`. `npm audit --omit=dev --audit-level=high`: 0 vulnerabilities.
- Synced files: `sync.mjs --check` against tooling `origin/main` c7c8497 reports no drift; tooling's `manifest.json` now has an `activity-log` target. `CHANGELOG.md` present; the pending first-release changeset is kept.
- RFC §9 gaps re-checked on 0.5.8: none is closed by a like-for-like swap.
  - gap 5: `redactString` is exported from `@strutvane/framework/log` (already on 0.4.2; still not from `/core`), but the package's rules differ on purpose (`src/redact.ts`: `Basic …` and `Token …` are not matched, because in business data "Basic plan" is a product name; a spaced `key = value` loses the rest of the line), so a swap is not like-for-like and would change what is stored. Kept; a follow-up could build on the framework function with these rules as options.
  - gap 8: unchanged (the root still exports the v1 class; `/database` exports the ORM's); `isTenantRequired` keeps matching by name and code, which works on both lines.
  - gaps 1–4, 6, 7: no new seam in 0.5.x (no `original` on model events, no `Model.observe`, no tenant directory, no table → model registry, `readableFieldsFor` still internal).
  - New in 0.5.0 and relevant later: the screen registry (RFC-0016) for the History tab / Activity page instead of waiting for ui's detail-tab registry.
- Gate after the change (`npm ci`, then `npm run ci` 3x in a row, Windows, machine shared with other gates): 120/120 tests each run; coverage statements 97.18, branches 94.46, functions 98.52, lines 97.78; build OK; durations 103 s, 121 s, 344 s. After the secrets-marker change, 3x again: 120/120 each, same coverage, build OK (221 s, 74 s, 88 s). *(agent-reported until the coordinator re-runs it)*

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).

## Next
- Held: the lead accepts RFC-0017 (hub#49) and sets up the npm trusted publisher; then merge this PR, then set `RELEASE_ENABLED`, then the version PR (HANDOFF lesson: never the variable before the feature merge, or `0.0.0` is staged; never `changeset version` on this branch).

## Not done / follow-ups
- No MySQL / server-Postgres runs (no Docker used): the ORM and migrations are the framework's own, covered there.
- Port RFC.md to the hub.
- UI (History tab, Activity page) after ui's detail-tab registry.
