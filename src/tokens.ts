/**
 * The container token the provider binds, in its own module so `activity()` and the provider can
 * both use it without importing each other.
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import type { ActivityRecorder } from './recorder.ts'

/**
 * The running app's recorder (bound at boot when the activity log is enabled).
 *
 * @example
 * await app.make(ActivityRecorderToken).prune(undefined)
 */
export const ActivityRecorderToken: Token<ActivityRecorder> = token<ActivityRecorder>(
  'strutvane.activity-log.recorder',
)
