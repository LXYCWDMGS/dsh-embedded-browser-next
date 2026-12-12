/**
 * Did the action actually move the page?
 *
 * A click that opens a page, a form submit and an Enter press all answer with the
 * same blunt `{ ok: true }`. The model then has to spend a whole snapshot to find
 * out whether anything happened — or it assumes nothing did and clicks again.
 * Reading `url`/`title` before and after is cheap enough to do on every action, and
 * a changed pair is the single most useful sentence we can add.
 *
 * Everything here is deliberately pure and free of manager/guest knowledge: the
 * v1.1.0 speed work hinges on this behaviour, so it is unit-tested directly rather
 * than only through the tool layer (which imports the DSH host and cannot load
 * under `node --test`).
 *
 * @module dsh-embedded-browser/settle
 */

/** Default pause between an action and reading the page back. */
export const DEFAULT_SETTLE_MS = 200

/** Upper bound on a configured settle pause: long settles are latency, not accuracy. */
export const MAX_SETTLE_MS = 2_000

/**
 * The parts of a page identity worth comparing.
 *
 * @param info - a `pageInfo` answer, or anything else that may not be one.
 * @returns `{ url, title }` with absent parts omitted, or undefined for no answer.
 */
export function identityOf(info) {
  if (info === null || typeof info !== 'object') return undefined
  const url = typeof info.url === 'string' ? info.url : undefined
  const title = typeof info.title === 'string' ? info.title : undefined
  if (url === undefined && title === undefined) return undefined
  return url === undefined ? { title } : title === undefined ? { url } : { url, title }
}

/**
 * The new identity when the page moved, otherwise undefined.
 *
 * Both sides must be readable: an unreadable "before" means we cannot claim a
 * change, and a confident `changed` that is really "unknown" is worse than silence.
 *
 * @param before - identity read before the action.
 * @param after - identity read after it.
 * @returns the after identity when `url` or `title` differs.
 */
export function diffIdentity(before, after) {
  if (before === undefined || after === undefined) return undefined
  if (before.url === after.url && before.title === after.title) return undefined
  return after
}

/**
 * Clamp a configured settle pause.
 *
 * @param config - plugin config; `settleDelayMs` overrides the default, and tests
 *   pass 0 so an action test measures the action rather than this pause.
 * @returns milliseconds to wait, within `0..MAX_SETTLE_MS`.
 */
export function settleDelay(config) {
  const wanted = Number(config?.settleDelayMs ?? DEFAULT_SETTLE_MS)
  if (!Number.isFinite(wanted)) return DEFAULT_SETTLE_MS
  return Math.min(MAX_SETTLE_MS, Math.max(0, wanted))
}

/**
 * Wait one settle pause.
 *
 * @param ms - milliseconds; `0` resolves on the next tick.
 */
export function pause(ms) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}
