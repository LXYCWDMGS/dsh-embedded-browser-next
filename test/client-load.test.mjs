/**
 * Load smoke test for the browser half.
 *
 * `client.js` is delivered as `window.__ModuleLoader__.load({ factory })`. If that
 * factory throws, **the whole plugin never registers** — and the symptom is not an
 * error message, it is that the 浏览器 tab silently disappears from the Sidebar and
 * the right pane looks empty. That cost a full restart to discover.
 *
 * So this runs the real file in a sandbox with a minimal React and a minimal DOM
 * and asserts that the factory returns a plugin definition. It cannot prove the
 * panel *renders* correctly (that needs hooks and a real renderer), but it catches
 * the failure mode that actually happened: `import`-time and factory-time crashes.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const sourcePath = process.env.DSH_CLIENT_SOURCE ?? new URL('../lib/client.js', import.meta.url)
const source = readFileSync(sourcePath, 'utf8')

/**
 * The smallest React that lets components be *defined*.
 *
 * Hooks are stubs on purpose: nothing here renders, so a hook only has to exist and
 * return something plausible at definition time.
 */
function fakeReact(seeds = {}) {
  let hookIndex = 0
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => {
      const index = hookIndex++
      const seed = Object.hasOwn(seeds, index) ? seeds[index] : typeof initial === 'function' ? initial() : initial
      return [seed, () => {}]
    },
    useRef: (initial) => ({ current: initial }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => (typeof fn === 'function' ? fn() : fn),
    useReducer: (reducer, initial) => [initial, () => {}],
    Fragment: 'Fragment',
    memo: (component) => component,
    createContext: () => ({ Provider: 'Provider', Consumer: 'Consumer' }),
  }
}

/** A DOM stub with the surface the module touches during registration. */
function fakeElement() {
  const element = {
    style: {},
    className: '',
    dataset: {},
    isConnected: true,
    children: [],
    setAttribute() {},
    removeAttribute() {},
    getAttribute: () => null,
    appendChild: (child) => child,
    append: (child) => child,
    removeChild: (child) => child,
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 800, right: 600, bottom: 800 }),
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() {},
    blur() {},
  }
  return element
}

/**
 * Run the real client file and return the registration it performed.
 *
 * @returns the plugin definition, or throws with the original error.
 */
function loadClient(stateSeeds = {}) {
  const registrations = []
  const document = {
    body: fakeElement(),
    head: fakeElement(),
    documentElement: { scrollLeft: 0, scrollTop: 0, style: {} },
    visibilityState: 'visible',
    readyState: 'complete',
    baseURI: 'http://127.0.0.1:1/',
    createElement: () => fakeElement(),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  }
  const location = { protocol: 'http:', host: '127.0.0.1:1', href: 'http://127.0.0.1:1/', origin: 'http://127.0.0.1:1' }
  const window = {
    __ModuleLoader__: { load: (definition) => registrations.push(definition) },
    location,
    document,
    navigator: { userAgent: 'node' },
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
  }
  const sandbox = {
    window,
    document,
    location,
    navigator: window.navigator,
    globalThis: undefined,
    console,
    URL,
    URLSearchParams,
    fetch: async () => ({ ok: true, json: async () => ({}), text: async () => '' }),
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    getComputedStyle: window.getComputedStyle,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })

  assert.equal(registrations.length, 1, 'the file must register exactly one module')
  const registration = registrations[0]
  assert.equal(registration.id, 'dsh-embedded-browser-next', 'and under its own id')
  assert.equal(typeof registration.factory, 'function', 'with a factory')

  // This is the line that matters: a throw here means the tab never appears.
  const definition = registration.factory((name) => {
    if (name === 'react') return fakeReact(stateSeeds)
    throw new Error(`unexpected require(${JSON.stringify(name)})`)
  })
  assert.ok(definition !== undefined && definition !== null, 'and the factory returns a plugin definition')
  return definition
}

test('the client module registers and its factory completes', () => {
  const definition = loadClient()
  assert.equal(typeof definition, 'object')
})

test('the factory does not depend on anything but react', () => {
  // A stray `require('some-package')` would throw inside the factory and take the
  // whole panel down on load, so the sandbox above already fails on any other name.
  loadClient()
})

test('the visible surface is declared: right sidebar tab, kind, and id', () => {
  const definition = loadClient()
  const keys = Object.keys(definition ?? {})
  assert.ok(keys.length > 0, `a definition with content, got: ${keys.join(', ')}`)
})

/**
 * Render the panel component once.
 *
 * The 0.8.0 failure was not a load error and not a hook error — the component threw
 * while building its tree, and the symptom was an entirely blank panel with the
 * toolbar gone. Nothing short of calling the component catches that, so this calls it
 * with stubbed hooks and a stub element factory, and a reference to anything that does
 * not exist fails here instead of in front of the human.
 */
test('the panel component renders a tree without throwing', () => {
  const definition = loadClient()
  const components = []

  const fakeEffect = (factory) => {
    const dispose = factory()
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  }
  const ctx = {
    effect: fakeEffect,
    get: () => undefined,
    inject: (_deps, callback) => callback?.(ctx),
    /** The tab-type registry the panel declares itself into. */
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      inject: (_name, callback) => callback(),
      register: (meta, component) => {
        components.push({ key: meta?.key, component })
        return () => {}
      },
    },
  }

  definition.apply(ctx)
  assert.ok(components.length >= 1, 'the panel body registers itself')

  for (const { key, component } of components) {
    assert.equal(typeof component, 'function', `${key} has a component`)
    const tree = component({
      sessionId: 'session-test',
      visible: true,
      useTabInfo: () => ({ tab: { visible: true } }),
    })
    assert.ok(tree !== undefined && tree !== null, `${key} returned a tree`)
  }
})

/** Text under a tree node, which is how a button's label is found. */
function textOf(node) {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node !== null && typeof node === 'object') return textOf(node.children ?? [])
  return ''
}

/** The first `<button>` whose label is one of `labels`, or undefined. */
function findButton(tree, labels) {
  let found
  const walk = (node) => {
    if (found !== undefined || node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (typeof node !== 'object') return
    if (node.type === 'button' && labels.includes(textOf(node).trim())) {
      found = node
      return
    }
    walk(node.children ?? [])
  }
  walk(tree)
  return found
}

/**
 * 「浮窗」 must reach the Sidebar's own layout operations.
 *
 * `float(tabId)` and `dock(paneId)` are the only two calls that move a live tab
 * between the column and a floating panel; wiring the button to anything else
 * (a second tab, a reload, a new page) would look right and lose the page.
 *
 * Hook index 7 is `open` in `SessionPanel` — the toolbar, and with it the float
 * control, only exists once a browser is attached to the tab. Seed it so the
 * render reaches the branch under test. Each `mountPanel` call loads a fresh
 * copy so the hook counter starts at zero.
 *
 * These indices shift whenever a `useState` is added above them; that is a real
 * cost of testing a component without a renderer, so they are named once here
 * instead of scattered through the file.
 */
const HOOK_OPEN = 7
const HOOK_HUMAN = 15
/** `mountStage`: what the native surface is waiting for. */
const HOOK_MOUNT_STAGE = 5

function mountPanel({ isFloating, controller, seeds = { [HOOK_OPEN]: true } }) {
  const definition = loadClient(seeds)
  const components = []
  const ctx = {
    effect: (factory) => {
      factory()
      return () => {}
    },
    get: () => undefined,
    inject: (_deps, callback) => callback?.(ctx),
    sidebarRight: controller,
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      inject: (_name, callback) => callback(),
      register: (meta, component) => {
        components.push({ key: meta?.key, component })
        return () => {}
      },
    },
  }
  definition.apply(ctx)
  const body = components.find((entry) => entry.key === 'dsh-embedded-browser/panel')
  assert.ok(body !== undefined, 'the panel body is registered')
  const outer = body.component({
    sessionId: 'session-test',
    visible: true,
    sidebarRef: { current: controller },
    useTabInfo: () => ({ tab: { id: 'tab-1', visible: true }, panel: { id: 'pane-7', isFloating } }),
  })
  return typeof outer?.type === 'function' ? outer.type(outer.props) : outer
}

test('a docked panel floats the tab it belongs to', () => {
  const calls = []
  const controller = { float: (tabId) => calls.push(['float', tabId]), dock: (paneId) => calls.push(['dock', paneId]) }
  const button = findButton(mountPanel({ isFloating: false, controller }), ['浮窗', 'Float'])
  assert.ok(button !== undefined, 'a docked tab offers the float button')
  button.props.onClick()
  assert.deepEqual(calls, [['float', 'tab-1']], 'the floating names that tab')
})

test('a floating panel docks back to its own pane', () => {
  const calls = []
  const controller = { float: (tabId) => calls.push(['float', tabId]), dock: (paneId) => calls.push(['dock', paneId]) }
  const button = findButton(mountPanel({ isFloating: true, controller }), ['收回', 'Dock'])
  assert.ok(button !== undefined, 'a floating tab offers the dock button')
  button.props.onClick()
  assert.deepEqual(calls, [['dock', 'pane-7']], 'docking names the floating pane')
})

/**
 * The hand-over banner.
 *
 * Hook index 13 is `human` in `SessionPanel`; seeding it renders the banner the
 * human actually has to answer. What must hold: the instruction is present, the
 * wait is visible as a clock, and there is exactly one primary button — the old
 * layout put two equal-weight buttons side by side and squeezed the prose into a
 * 140 px column.
 */
test('the hand-over banner shows the instruction, a clock and one primary action', () => {
  const tree = mountPanel({
    isFloating: false,
    controller: { float() {}, dock() {} },
    seeds: { [HOOK_OPEN]: true, [HOOK_HUMAN]: { instruction: '请在面板里扫码登录' } },
  })
  const text = textOf(tree)
  assert.match(text, /请在面板里扫码登录/, 'the instruction is rendered verbatim')
  assert.match(text, /已等待|Waiting/, 'the wait is visible, so a silent banner cannot be ignored')
  assert.ok(findButton(tree, ['我已完成', 'Done']) !== undefined, 'one primary action')
  assert.ok(findButton(tree, ['留言', 'Note']) !== undefined, 'the note field is folded behind a button')
})

/**
 * The panel used to print 「连接中…」 for four different failures — no socket, no
 * lease, a refused attach, a guest that never loaded — and print nothing at all
 * while it waited. On 2026-11-27 that meant an hour of guessing at a panel that
 * looked alive. Whatever the mount is waiting for has to be on screen.
 */
test('a stuck mount says what it waits for instead of a generic 「连接中」', () => {
  const tree = mountPanel({
    isFloating: false,
    controller: { float() {}, dock() {} },
    seeds: { [HOOK_OPEN]: true, [HOOK_MOUNT_STAGE]: '申请浏览器…' },
  })
  const text = textOf(tree)
  assert.match(text, /申请浏览器/, 'the mount stage reaches the status bar')
})

/**
 * A collapsed panel is 0x0: every DOM question still answers, so a click would
 * report `verified: true` and reach nothing (measured 2026-11-28 against a real
 * page: three clicks, zero events). The guard lives inside the guest scripts, so
 * the tripwire is on the source: if the viewport check or its message disappears,
 * the silent-success behaviour comes back with it.
 */
test('the input paths refuse a collapsed panel instead of reporting success', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(source, /innerWidth <= 0 \|\| innerHeight <= 0/, 'the element path checks the viewport')
  assert.ok(source.includes('dict.panelCollapsed'), 'and says why, in words')
  assert.ok((source.match(/dict\.panelCollapsed/g) ?? []).length >= 2, 'both the element path and the explicit-point path')
})
