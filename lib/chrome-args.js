/**
 * Chrome switch list assembly.
 *
 * Two copies of the same switch make Chrome exit at startup, and the switch list
 * comes from three places: the built-in defaults, the mode-specific block, and the
 * user's `extraArgs` config. The last one is hand-written, so "the same flag twice"
 * is a realistic mistake rather than a theoretical one.
 *
 * Kept here, apart from the manager, so the rule can be unit-tested without
 * launching a browser.
 *
 * @module dsh-embedded-browser/chrome-args
 */

/**
 * Append every switch in `extra` that the list does not already carry.
 *
 * Order is preserved — a later switch can override an earlier one, so the base
 * list must stay first. Non-array input is ignored: a malformed config should not
 * take the browser down.
 *
 * @param args - the switch list so far, mutated in place.
 * @param extra - switches from configuration.
 * @returns the same array, for chaining.
 */
export function appendUniqueArgs(args, extra) {
  if (Array.isArray(extra) !== true) return args
  for (const arg of extra) {
    if (typeof arg !== 'string' || arg === '') continue
    if (args.includes(arg) !== true) args.push(arg)
  }
  return args
}
