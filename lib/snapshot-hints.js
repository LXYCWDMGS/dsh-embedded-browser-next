/**
 * A snapshot entry's stable handle.
 *
 * Snapshot indices are positional: every new snapshot renumbers them and any
 * re-render invalidates them. A page that re-renders between the read and the
 * click therefore leaves the caller with `#14 is gone` — even though the button it
 * meant is still sitting there with `id="login-btn"`.
 *
 * This module decides *which* attribute is worth handing back, and the page-side
 * collector (browser.js, client.js) applies the same rule with `CSS.escape` at the
 * point where the element is still in hand. Keeping the rule here makes it
 * unit-testable: the collectors themselves can only run inside a browser.
 *
 * @module dsh-embedded-browser/snapshot-hints
 */

/**
 * Longest hint worth attaching.
 *
 * A selector longer than this is a positional path dressed up as a handle — it is
 * fragile *and* it costs context on every entry, so it is better omitted.
 */
export const STABLE_SELECTOR_MAX = 40

/** Quote-safe attribute value, matching what the page-side collector emits. */
function attributeValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * Pick a short, stable selector for an element's attributes.
 *
 * Priority follows how stable the attribute is against a framework re-render:
 * an id is authored once, `data-testid` is authored for testing, and `name` is
 * authored for the form — everything else (class, position) is incidental.
 *
 * @param attributes - `{ id, testId, name }`, taken from the live element.
 * @returns a selector of at most {@link STABLE_SELECTOR_MAX} characters, or
 *   undefined when no attribute qualifies.
 */
export function selectorHint({ id, testId, name } = {}) {
  const candidates = []
  if (typeof id === 'string' && id !== '') candidates.push(`#${id}`)
  if (typeof testId === 'string' && testId !== '') candidates.push(`[data-testid="${attributeValue(testId)}"]`)
  if (typeof name === 'string' && name !== '') candidates.push(`[name="${attributeValue(name)}"]`)
  for (const candidate of candidates) {
    if (candidate.length <= STABLE_SELECTOR_MAX) return candidate
  }
  return undefined
}
