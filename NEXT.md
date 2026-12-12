# NEXT: `feat/activity-log-0.1`

Branch: `feat/activity-log-0.1` (from `origin/main`, which held only README and LICENSE).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- RFC.md (design, framework gaps, threat model).
- Spike (not committed): model events on a v2 `Application` (framework 0.4.2) arrive after commit with the tenant, actor and request id.

## In progress
- Implementation (src/), tests, README.

## How to verify
- `npm ci` then `npm run ci` (3× green before any PR).

## Not done / follow-ups
- Add a `strutvane-activity-log` target to strutvane-tooling `manifest.json`.
- Port RFC.md to the hub.
