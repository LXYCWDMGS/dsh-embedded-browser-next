/**
 * Housekeeping for the screenshots that fall back to the system temp directory.
 *
 * A screenshot only lands there when the attachment service is unavailable, so
 * nobody is watching that directory: a long-lived machine accumulated one PNG per
 * capture until the temp volume filled. This module owns what to keep and what to
 * delete; it is separate from `tools.js` so the rule can be unit-tested without the
 * DSH host package that file imports.
 *
 * @module dsh-embedded-browser/temp-shots
 */

import { readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'

/** Prefix of the fallback screenshots this plugin leaves in the temp directory. */
export const TEMP_SHOT_PREFIX = 'dsh-embedded-browser-'

/** Keep at least this many recent files regardless of age. */
export const TEMP_SHOT_KEEP = 10

/** Delete anything older than this even when it is among the newest, unless kept. */
export const TEMP_SHOT_MAX_AGE_MS = 3_600_000

/**
 * Delete old fallback screenshots.
 *
 * Keeps the newest {@link TEMP_SHOT_KEEP} files that are also younger than
 * {@link TEMP_SHOT_MAX_AGE_MS}; deletes everything else that matches the prefix.
 * Every failure is swallowed — housekeeping must never break a working capture.
 *
 * @param dir - directory to sweep (normally `os.tmpdir()`).
 * @param options - `keep` and `maxAgeMs` overrides, for tests.
 * @returns the paths it deleted, for tests and diagnostics.
 */
export async function pruneTempScreenshots(
  dir,
  { keep = TEMP_SHOT_KEEP, maxAgeMs = TEMP_SHOT_MAX_AGE_MS } = {},
) {
  const removed = []
  try {
    const names = await readdir(dir)
    const shots = []
    for (const name of names) {
      if (name.startsWith(TEMP_SHOT_PREFIX) !== true || name.endsWith('.png') !== true) continue
      const path = join(dir, name)
      try {
        const info = await stat(path)
        shots.push({ path, mtime: info.mtimeMs })
      } catch {
        /* vanished between readdir and stat */
      }
    }
    shots.sort((a, b) => b.mtime - a.mtime)
    const now = Date.now()
    for (const [index, shot] of shots.entries()) {
      if (index < keep && now - shot.mtime <= maxAgeMs) continue
      try {
        await unlink(shot.path)
        removed.push(shot.path)
      } catch {
        /* already gone, or held open by another program */
      }
    }
  } catch {
    /* an unreadable temp directory costs nothing */
  }
  return removed
}
