/**
 * Who may read what: the app's policies decide, through the framework's `PolicyRegistry`, and
 * every doubt denies (blueprint §5.2, ADR-0008's spirit: only a literal `true` allows).
 *
 * - **Feed:** `viewAny` on the policy target `ActivityLog` (`app/policies/activity-log.policy.ts`,
 *   or `registry.register({ name: 'ActivityLog' }, policy)`). No such policy denies.
 * - **Record history:** `view` on the live record, through the subject model's policy; for a
 *   soft-deleted record also `restore` (the framework's own controllers bind trashed rows only
 *   for `restore`).
 * - **Field-level read rules:** the subject policy's `readableFields(user)`, unless its
 *   `before(user, 'view')` is `true` (an administrator reads everything, as on the record itself).
 *   A policy that throws, or answers something that isn't a list of names, shows no field.
 *
 * The framework's own `readableFieldsFor` is internal on 0.4.2 (RFC §9 gap 7), so its rule is
 * repeated here in a few lines.
 *
 * @module
 */
import type { AuthUser, Policy, PolicyRegistry, PolicyTarget } from '@strutvane/framework'

/** The policy target whose `viewAny` grants the feed. */
export const ACTIVITY_LOG_TARGET: PolicyTarget = Object.freeze({ name: 'ActivityLog' })

/**
 * May `user` read the feed? Errors deny.
 *
 * @example
 * await mayReadFeed(registry, ctx.user)
 */
export async function mayReadFeed(
  registry: PolicyRegistry,
  user: AuthUser | null,
): Promise<boolean> {
  try {
    return (await registry.allows(ACTIVITY_LOG_TARGET, 'viewAny', user)) === true
  } catch {
    return false
  }
}

/**
 * May `user` do `ability` (`view`, `restore`) to `record` of the model named `modelName`? No
 * policy, no such method, or an error denies.
 *
 * @example
 * await mayOnRecord(registry, 'Invoice', 'view', ctx.user, invoice)
 */
export async function mayOnRecord(
  registry: PolicyRegistry,
  modelName: string,
  ability: 'view' | 'restore',
  user: AuthUser | null,
  record: object,
): Promise<boolean> {
  try {
    return (await registry.allows({ name: modelName }, ability, user, record)) === true
  } catch {
    return false
  }
}

/**
 * The fields `user` may read of the model named `modelName`: `undefined` means every field (no
 * policy, or no field rules), a list limits them. Errors show nothing (`[]`).
 *
 * @example
 * await readableFields(registry, 'Employee', ctx.user) // ['name', 'team']
 */
export async function readableFields(
  registry: PolicyRegistry,
  modelName: string,
  user: AuthUser | null,
): Promise<readonly string[] | undefined> {
  let policy: Policy<unknown> | undefined
  try {
    policy = await registry.discover({ name: modelName })
  } catch {
    return []
  }
  if (policy === undefined) return undefined
  try {
    if (policy.before?.(user, 'view') === true) return undefined
    if (typeof policy.readableFields !== 'function') return undefined
    const fields: unknown = await policy.readableFields(user)
    if (fields === undefined) return undefined
    if (Array.isArray(fields) && fields.every((field) => typeof field === 'string')) return fields
    return []
  } catch {
    return []
  }
}
