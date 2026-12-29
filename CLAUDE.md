# CLAUDE.md: Strutvane Activity log (`@strutvane/activity-log`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

Per-record change history for Strutvane apps (spatie/laravel-activitylog): records created/updated/deleted/restored of the models listed in `config/activity.ts` into `activity_log`, with actor, tenant, request id and redacted old → new values, plus `activity()` custom entries and a read-only JSON API (record history + feed). An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.4.0 || ^0.5.0`; dev pinned to 0.5.8) through its public subpaths, never on another add-on. Design: `RFC.md` (to be ported to the hub).

## Status

- 0.1 in development on `feat/activity-log-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- A target in strutvane-tooling's `manifest.json` (`activity-log`); `sync.mjs --check` reports no drift.

## Code map

| Path | What |
|---|---|
| `src/settings.ts` | `config/activity.ts` validation (unknown keys refused) |
| `src/redact.ts` | Attribute-name rules, key matcher, free-text patterns, size bounds |
| `src/changes.ts` | Builds an entry's `properties` and snapshot from a model event |
| `src/store.ts` | The `ActivityEntry` ORM model and the store (insert, previous snapshot, pages, prune) |
| `src/recorder.ts` | Event listeners: per-record serialization, tenancy checks, pruning on write, error swallowing |
| `src/activity.ts` | `activity()` for custom entries |
| `src/policy.ts` | Policy lookups: subject `view`, `ActivityLog` `viewAny`, `readableFields` |
| `src/http/*` | Strict query parser, route handlers, RFC 9457 responses |
| `src/commands.ts` | `activity:prune` |
| `src/cli.ts` | the `strutvane.commands` module: the same command, booting the app, so `node strut` finds it (A-14) |
| `src/provider.ts` | Service provider: settings, listeners, routes, command, schedule, tokens |
| `src/installer.ts`, `src/install/*` | `node strut install:activity-log` |

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker: SQLite (`node:sqlite`) and PGlite run in process; migrations replay through the framework's real sandbox.

## Gotchas

- The capture seam is the ORM's model events (after commit). `resource.*` hooks don't run on the v2 path (framework #44).
- Redact **before** writing, never on the way out; the snapshot column is redacted too.
- `activity_log` is a tenant table in tenancy apps: query it through the `ActivityEntry` model (tenant scope), and raw SQL only through `unsafeRaw` with an explicit tenant condition.
- Never log database error messages (they can quote data): names and codes only.
- A hidden history is the same 404 as a missing one (no enumeration).

## Boundaries (non-negotiable)

- Connections used: container tokens (`EventBusToken`, `PolicyRegistryToken`, `LoggerToken`, `ClockToken`, `DatabaseConnectionToken`), domain events (`<model>.created/.updated/.deleted/.restored`), HTTP routes (`app.addRoutes`), a console command, the installer.
