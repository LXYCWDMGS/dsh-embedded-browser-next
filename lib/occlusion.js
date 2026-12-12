/**
 * Naming what swallowed a click.
 *
 * `verified: false` says the click may have missed; it does not say why. The common
 * cause is not a stale index but something on top of the target — a cookie banner,
 * a consent modal, an ad overlay — where the only useful next move is "close that
 * first". Both collectors (browser.js and the panel bundle) detect it inside the
 * page; this module owns the wording so the answer reads the same on both surfaces,
 * and so the wording itself is testable outside a browser.
 *
 * @module dsh-embedded-browser/occlusion
 */

/** Tag and label are the minimum a caller needs to find the covering node again. */
export function occluderNode({ tag, label, id, selector } = {}) {
  const node = { tag: String(tag ?? '').toLowerCase() }
  if (typeof label === 'string' && label !== '') node.label = label
  // The page-side probe already escaped the id for CSS; only build one when it did
  // not, so a caller never gets a selector that cannot be parsed.
  if (typeof selector === 'string' && selector !== '') node.selector = selector
  else if (typeof id === 'string' && id !== '') node.selector = `#${id}`
  return node
}

/**
 * One sentence the model can act on: what is in the way, and what to do.
 *
 * @param node - as returned by {@link occluderNode}.
 */
export function occlusionNote(node) {
  const named = node.label === undefined ? '' : ` “${node.label}”`
  return `落点被 <${node.tag}>${named} 挡住了，这一下实际点在它身上。多半是弹窗、遮罩或 cookie 横幅——先关掉它，再点目标。`
}
