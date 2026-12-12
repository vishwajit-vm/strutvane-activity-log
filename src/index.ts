/**
 * `@strutvane/activity-log`: per-record change history for Strutvane apps, in the spirit of
 * spatie/laravel-activitylog. Most apps only need the provider (`@strutvane/activity-log/provider`,
 * listed by the installer), the tables to record in `config/activity.ts`, and `activity()` for
 * custom entries:
 *
 * ```ts
 * import { activity } from '@strutvane/activity-log'
 * await activity('invoice.sent', { subject: invoice, properties: { channel: 'email' } })
 * ```
 *
 * The other exports are the building blocks, for custom setups and tests: settings, name rules,
 * redaction, change building, the store, the recorder, the policy checks, the query parsers and
 * the handlers.
 *
 * @module
 */
export { type ActivityOptions, activity, subjectOf } from './activity.ts'
export {
  type AttributeChange,
  type BuiltChange,
  bounded,
  buildChange,
  type CapturedEvent,
  type CaptureRules,
  type EntryProperties,
  isLoggable,
  MAX_PROPERTIES,
  MAX_SNAPSHOT,
  type Snapshot,
  snapshotOf,
} from './changes.ts'
export { pruneCommand } from './commands.ts'
export {
  ActivityLogError,
  type ActivityLogErrorCode,
  type ActivityLogProblem,
  isActivityLogError,
  PROBLEMS,
} from './errors.ts'
export {
  type ActivityHandlers,
  createHandlers,
  type EntryView,
  type HandlerOptions,
  view,
} from './http/handlers.ts'
export { type ParsedQuery, parseFeedQuery, parseHistoryQuery } from './http/query.ts'
export {
  ATTRIBUTE_NAME,
  EVENT_NAME,
  isAttributeName,
  KEY_TEXT,
  keyText,
  LOG_NAME,
  MODEL_NAME,
  modelNameFor,
  REFUSED_NAMES,
  TABLE_NAME,
} from './names.ts'
export { ACTIVITY_LOG_TARGET, mayReadFeed, mayViewRecord, readableFields } from './policy.ts'
export {
  ActivityRecorder,
  type ActivitySubject,
  type CustomEntry,
  MAX_DESCRIPTION,
  type RecorderBus,
  type RecorderOptions,
} from './recorder.ts'
export { createRedactor, ELIDED, REDACTED, type RedactOptions, type Redactor } from './redact.ts'
export {
  type ActivitySettings,
  CONFIG_KEY,
  DEFAULT_PATH,
  MODEL_VERBS,
  type ModelSettings,
  type ModelVerb,
  resolveSettings,
} from './settings.ts'
export {
  ActivityStore,
  DEFAULT_LIMIT,
  ENTRIES_TABLE,
  type EntryFilters,
  type EntryPage,
  MAX_LIMIT,
  type NewEntry,
  type StoredEntry,
} from './store.ts'
export { ActivityRecorderToken } from './tokens.ts'
