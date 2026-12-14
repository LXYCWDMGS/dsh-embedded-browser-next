/**
 * Where the page is visible, and when that is worth saying out loud.
 *
 * A tool answer carries `layer` — `sidebar`, `float`, `window` or `headless` —
 * because coordinates and logins mean different things on each. The *first* time a
 * page moves, the answer also has to say so: an agent that keeps clicking at the
 * coordinates it measured on a docked panel, while the page now lives in a separate
 * window, is not making a small mistake.
 *
 * This lived inside the router as a `Map` plus a decorator. It is its own module so
 * the transition rules are unit-tested directly instead of only through a routed
 * call with a fake manager and hub.
 *
 * @module dsh-embedded-browser/surface-state
 */

/** What each layer means, in the words the model gets when a move happens. */
export const LAYER_NOTE = {
  sidebar:
    '页面现在在对话右侧栏里（sidebar）。这是 DSH 分配的临时分区：退出 DSH 后登录态清空，也不与独立窗口互通；受站点隔离限制，点不进跨域 iframe。需要长期登录态、跨域 iframe 点击或原版下载时，改用 present({ mode: "window" })。',
  float:
    '页面现在是 DSH 窗口内的浮动面板（float）：可以拖走、放大，切到别的对话就会收起来。它与侧栏同属 DSH 临时分区：退出 DSH 后登录态清空，不与独立窗口互通，也点不进跨域 iframe；需要长期登录态或跨域点击时改用 present({ mode: "window" })。',
  window:
    '页面现在在一台独立的浏览器窗口里（window）：走磁盘上的持久化 profile，登录态跨重启保留并与其它会话共享；经 CDP 驱动，支持点击跨域 iframe 与原版下载。',
  headless:
    '页面现在在后台那台看不见的浏览器里（headless）：人看不到你在做什么，但它与独立窗口共享同一个磁盘持久化 profile（登录态跨重启保留、多会话共享），并且走 CDP，可以点击跨域 iframe。',
}

/**
 * Per-session surface tracking.
 *
 * @param options - `notes` replaces the wording, for tests or another locale.
 * @returns `{ decorate, forget, size }`.
 */
export function createSurfaceState({ notes = LAYER_NOTE } = {}) {
  /** Last layer observed per session, so one move is reported once, not every call. */
  const lastLayer = new Map()

  return {
    /**
     * Attach the current layer to a tool answer.
     *
     * `layer` always travels — it is a fact about the answer. `layerChanged` and
     * `layerNote` only on the first answer after a move, because a note repeated on
     * every call is noise the model pays for each time.
     *
     * A non-object answer is returned untouched: there is nowhere to put the fact,
     * and wrapping it would change the shape callers rely on.
     *
     * @param sessionId - the calling session.
     * @param layer - the surface the page is on now.
     * @param result - the answer to decorate.
     * @returns the decorated answer, or the original when it cannot carry one.
     */
    decorate(sessionId, layer, result) {
      if (result === null || typeof result !== 'object' || Array.isArray(result)) return result
      const previous = lastLayer.get(sessionId)
      lastLayer.set(sessionId, layer)
      if (previous === layer) return result
      const decorated = { ...result, layer }
      if (previous !== undefined) {
        decorated.layerChanged = `${previous} → ${layer}`
        decorated.layerNote = notes[layer]
      }
      return decorated
    },

    /** Forget a session whose tab or browser is gone. */
    forget(sessionId) {
      lastLayer.delete(sessionId)
    },

    /** How many sessions are tracked — for diagnostics and tests. */
    get size() {
      return lastLayer.size
    },
  }
}
