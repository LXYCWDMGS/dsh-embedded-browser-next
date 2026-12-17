/**
 * The in-page hand-over banner for standalone (headed) windows.
 *
 * It is driven over CDP only: install the binding, register the persistent
 * script for new documents, render once in the current document. A click comes
 * back through `Runtime.bindingCalled` (never page fetch, so CSP/CORS cannot
 * break it) and settles the broker. Every exit path removes the node, the
 * persistent script, the binding, and the listener; panel/headless sessions are
 * never touched because they have their own banner or no visible page.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'
const { HumanBroker } = await import('../lib/human.js')
const {
  WindowOverlay,
  OVERLAY_BINDING,
  OVERLAY_HOST_ID,
  buildOverlayScript,
  buildOverlayTeardownScript,
} = await import('../lib/window-overlay.js')

function makePage() {
  const sent = []
  const listeners = new Map()
  let scriptSeq = 0
  let offCount = 0
  return {
    sent,
    get offCount() {
      return offCount
    },
    async send(method, params, timeoutMs) {
      sent.push([method, params, timeoutMs])
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: `script-${++scriptSeq}` }
      return {}
    },
    on(method, handler) {
      if (!listeners.has(method)) listeners.set(method, new Set())
      listeners.get(method).add(handler)
      return () => {
        offCount += 1
        listeners.get(method).delete(handler)
      }
    },
    emit(method, params) {
      for (const handler of [...(listeners.get(method) ?? [])]) handler(params)
    },
    listenerCount(method) {
      return listeners.get(method)?.size ?? 0
    },
  }
}

function setup({ mode = 'headed', panel = false, page = makePage(), instruction = '请扫码登录' } = {}) {
  const events = []
  const human = new HumanBroker({ onEvent: (event) => events.push(event) })
  const pending = human.ask('s1', instruction, { timeoutMs: 60_000 })
  const request = human.snapshot('s1')
  const pageRef = page
  const manager = {
    mode,
    session: (sessionId) => (sessionId === 's1' ? { id: 's1', page: pageRef } : undefined),
    ensureSession: async (sessionId) => ({ id: sessionId, page: pageRef }),
  }
  const hub = { guestAvailable: () => panel }
  const overlay = new WindowOverlay({ manager, human, hub, logger: { debug() {} } })
  return { overlay, human, manager, hub, page: pageRef, pending, request, events }
}

async function until(check, { attempts = 100, delayMs = 5 } = {}) {
  for (let index = 0; index < attempts; index += 1) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
  return check()
}

function teardownCalls(page) {
  return page.sent.filter(([method]) => method === 'Runtime.removeBinding' || method === 'Page.removeScriptToEvaluateOnNewDocument')
}

test('a headed, non-panel session gets the binding, persistent script and current-document render in order', async () => {
  const { overlay, human, page, request, pending } = setup()
  try {
    const shown = await overlay.show('s1', request)
    assert.equal(shown, true)
    assert.equal(overlay.has('s1'), true)
    const methods = page.sent.map(([method]) => method)
    assert.deepEqual(methods.slice(0, 3), [
      'Runtime.addBinding',
      'Page.addScriptToEvaluateOnNewDocument',
      'Runtime.evaluate',
    ])
    assert.deepEqual(page.sent[0][1], { name: OVERLAY_BINDING })
    const script = page.sent[1][1].source
    assert.equal(page.sent[2][1].expression, script, 'the current document renders with exactly the registered installer')
    assert.equal(page.sent[2][1].returnByValue, true)
    assert.equal(script.includes('AI 请求人工操作'), true)
    assert.equal(script.includes('我已完成'), true)
    assert.equal(script.includes('可选附言'), true)
    assert.equal(script.includes('attachShadow'), true)
    assert.equal(script.includes('position: fixed !important'), true)
    assert.equal(script.includes('top: 12px !important'), true)
    assert.equal(script.includes('right: 16px !important'), true)
    assert.equal(script.includes('z-index: 2147483647 !important'), true)
    assert.equal(script.includes('__dshEmbeddedHumanDone'), true)
  assert.equal(script.includes('fetch('), false, 'no page fetch: CSP/CORS cannot silence the answer')
  assert.equal(script.includes('window.top !== window'), true, 'the persistent script only mounts in the top document')
  assert.equal(page.listenerCount('Runtime.bindingCalled'), 1)
  } finally {
    human.cancel('s1', 'test cleanup')
  }
  void pending.catch(() => {})
})

test('a headless session or a mounted Sidebar guest never gets the in-page banner', async () => {
  const headless = setup({ mode: 'headless' })
  assert.equal(await headless.overlay.show('s1', headless.request), false)
  assert.deepEqual(headless.page.sent, [])
  assert.equal(headless.overlay.has('s1'), false)
  headless.human.cancel('s1', 'test cleanup')

  const panel = setup({ mode: 'headed', panel: true })
  assert.equal(await panel.overlay.show('s1', panel.request), false)
  assert.deepEqual(panel.page.sent, [])
  assert.equal(panel.overlay.has('s1'), false)
  panel.human.cancel('s1', 'test cleanup')
})

test('a click on 我已完成 returns through the binding, resolves the broker with the note, and removes everything', async () => {
  const { overlay, human, page, request, pending } = setup()
  await overlay.show('s1', request)
  page.emit('Runtime.bindingCalled', {
    name: OVERLAY_BINDING,
    payload: JSON.stringify({ requestId: request.id, note: '已扫码确认' }),
  })
  const outcome = await pending
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.reply, '已扫码确认')
  assert.equal(human.has('s1'), false)

  assert.equal(await until(() => page.sent.some(([method]) => method === 'Runtime.removeBinding')), true)
  assert.equal(overlay.has('s1'), false)
  const methods = page.sent.map(([method]) => method)
  const teardownIndex = methods.lastIndexOf('Runtime.evaluate')
  assert.ok(teardownIndex > 2, 'a teardown evaluate ran after the render')
  assert.equal(page.sent[teardownIndex][1].expression, buildOverlayTeardownScript())
  assert.ok(methods.includes('Page.removeScriptToEvaluateOnNewDocument'))
  assert.ok(methods.includes('Runtime.removeBinding'))
  const removed = page.sent.find(([method]) => method === 'Page.removeScriptToEvaluateOnNewDocument')
  assert.equal(removed[1].identifier, 'script-1', 'the saved identifier is what gets removed')
  assert.equal(page.offCount, 1, 'the bindingCalled listener is detached')
  assert.equal(page.listenerCount('Runtime.bindingCalled'), 0)
})

test('a click without a note resolves with no reply', async () => {
  const { overlay, page, request, pending } = setup()
  await overlay.show('s1', request)
  page.emit('Runtime.bindingCalled', { name: OVERLAY_BINDING, payload: JSON.stringify({ requestId: request.id }) })
  const outcome = await pending
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.reply, undefined)
  await until(() => !overlay.has('s1'))
})

test('a stale or foreign binding payload cannot settle the live request', async () => {
  const { overlay, human, page, request } = setup()
  try {
    await overlay.show('s1', request)
    page.emit('Runtime.bindingCalled', { name: OVERLAY_BINDING, payload: JSON.stringify({ requestId: 'human-999999' }) })
    page.emit('Runtime.bindingCalled', { name: 'someOtherBinding', payload: JSON.stringify({ requestId: request.id }) })
    page.emit('Runtime.bindingCalled', { name: OVERLAY_BINDING, payload: 'not json' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(human.has('s1'), true, 'the real request is still waiting')
    assert.equal(overlay.has('s1'), true, 'and its banner is still installed')
  } finally {
    human.cancel('s1', 'test cleanup')
  }
  await overlay.clear('s1')
})

test('clear with a mismatched request id leaves the newer banner alone; matching id removes it', async () => {
  const { overlay, human, page, request } = setup()
  await overlay.show('s1', request)
  assert.equal(await overlay.clear('s1', { requestId: 'human-old' }), false)
  assert.equal(overlay.has('s1'), true)
  assert.deepEqual(teardownCalls(page), [])
  assert.equal(await overlay.clear('s1', { requestId: request.id }), true)
  assert.equal(overlay.has('s1'), false)
  assert.ok(page.sent.some(([method]) => method === 'Runtime.removeBinding'))
  human.cancel('s1', 'test cleanup')
})

test('a superseding request replaces the old overlay: old identifier removed, new script installed', async () => {
  const { overlay, human, page, pending: firstPromise } = setup()
  const first = human.snapshot('s1')
  await overlay.show('s1', first)
  const secondPromise = human.ask('s1', '第二个请求', { timeoutMs: 60_000 })
  const second = human.snapshot('s1')
  await overlay.show('s1', second)
  assert.equal(overlay.has('s1'), true)
  const registered = page.sent.filter(([method]) => method === 'Page.addScriptToEvaluateOnNewDocument')
  assert.equal(registered.length, 2)
  assert.ok(registered[1][1].source.includes('第二个请求'))
  const removed = page.sent.filter(([method]) => method === 'Page.removeScriptToEvaluateOnNewDocument')
  assert.equal(removed.length, 1)
  assert.equal(removed[0][1].identifier, 'script-1', 'the first registration was removed before the second was added')
  human.done(second.id, {})
  assert.equal((await firstPromise).status, 'superseded')
  assert.equal((await secondPromise).status, 'done')
  await overlay.clear('s1')
})

test('a request answered before show is not injected (stale show is a no-op)', async () => {
  const { overlay, human, page, request } = setup()
  human.done(request.id, {})
  assert.equal(await overlay.show('s1', request), false)
  assert.deepEqual(page.sent, [])
  assert.equal(overlay.has('s1'), false)
})

test('a failed injection rolls back the binding and listener instead of leaving a half-installed banner', async () => {
  const page = makePage()
  const originalSend = page.send.bind(page)
  page.send = async (method, params, timeoutMs) => {
    if (method === 'Page.addScriptToEvaluateOnNewDocument') {
      page.sent.push([method, params, timeoutMs])
      throw new Error('cannot register')
    }
    return await originalSend(method, params, timeoutMs)
  }
  const { overlay, human, request } = setup({ page })
  try {
    assert.equal(await overlay.show('s1', request), false)
    assert.equal(overlay.has('s1'), false)
    const methods = page.sent.map(([method]) => method)
    assert.ok(methods.includes('Runtime.addBinding'))
    assert.ok(methods.includes('Runtime.removeBinding'), 'the binding added before the failure is removed')
    assert.ok(!methods.includes('Page.removeScriptToEvaluateOnNewDocument'), 'nothing was registered, so nothing to remove')
    assert.equal(page.offCount, 1)
  } finally {
    human.cancel('s1', 'test cleanup')
  }
})

test('script builders isolate the host and escape page-controlled instruction text', () => {
  const script = buildOverlayScript({ id: 'human-1', instruction: '</script><img src=x onerror=alert(1)>\u2028' })
  assert.equal(script.includes('</script>'), false)
  assert.equal(script.includes('<img'), false)
  assert.ok(script.includes('\\u003c/script>'))
  assert.ok(script.includes(OVERLAY_HOST_ID))
  assert.ok(script.includes('attachShadow'))
  assert.ok(script.includes('textContent'), 'instruction is set as text, not innerHTML')
  assert.equal(script.includes('innerHTML'), false)
  const teardown = buildOverlayTeardownScript()
  assert.ok(teardown.includes(OVERLAY_HOST_ID))
  assert.ok(teardown.includes('removeChild'))
  assert.equal(teardown.includes('fetch('), false)
})

test('the installer really runs in a DOM: one shadow host, collapse toggle, and 我已完成 calls the binding', () => {
  const fakeElement = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      id: '',
      style: { cssText: '' },
      children: [],
      parentNode: null,
      textContent: '',
      value: '',
      type: '',
      placeholder: '',
      title: '',
      disabled: false,
      attributes: {},
      listeners: new Map(),
      setAttribute(name, value) {
        this.attributes[name] = String(value)
      },
      getAttribute(name) {
        return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null
      },
      appendChild(child) {
        child.parentNode = this
        this.children.push(child)
        return child
      },
      removeChild(child) {
        const index = this.children.indexOf(child)
        if (index >= 0) this.children.splice(index, 1)
        child.parentNode = null
        return child
      },
      addEventListener(type, handler) {
        if (!this.listeners.has(type)) this.listeners.set(type, [])
        this.listeners.get(type).push(handler)
      },
      attachShadow(options) {
        this.shadowMode = options?.mode
        this.shadowRoot = fakeElement('#shadow')
        return this.shadowRoot
      },
      click() {
        for (const handler of this.listeners.get('click') ?? []) handler({ preventDefault() {}, target: this })
      },
    }
    return el
  }
  const rootElement = fakeElement('html')
  const document = {
    readyState: 'complete',
    documentElement: rootElement,
    createElement: (tag) => fakeElement(tag),
    getElementById(id) {
      const walk = (node) => {
        if (node.id === id) return node
        for (const child of node.children) {
          const found = walk(child)
          if (found !== null) return found
        }
        return null
      }
      return walk(rootElement)
    },
  }
  const bound = []
  const window = { top: null, __dshEmbeddedHumanDone: (payload) => bound.push(payload) }
  window.top = window

  const script = buildOverlayScript({ id: 'human-1', instruction: '请扫码并确认登录' })
  new Function('window', 'document', script)(window, document)

  const host = document.getElementById(OVERLAY_HOST_ID)
  assert.ok(host, 'the fixed host is attached to the document')
  assert.equal(host.parentNode, rootElement)
  assert.equal(host.shadowMode, 'closed')
  assert.match(host.style.cssText, /position: fixed !important/)
  assert.match(host.style.cssText, /top: 12px !important/)
  assert.match(host.style.cssText, /right: 16px !important/)
  assert.match(host.style.cssText, /z-index: 2147483647 !important/)

  const flatten = (node, out = []) => {
    out.push(node)
    for (const child of node.children) flatten(child, out)
    return out
  }
  const nodes = flatten(host.shadowRoot)
  const card = host.shadowRoot.children[0]
  const body = card.children[1]
  const toggle = nodes.find((node) => node.tagName === 'BUTTON' && node.textContent === '–')
  const done = nodes.find((node) => node.tagName === 'BUTTON' && node.textContent === '我已完成')
  const input = nodes.find((node) => node.tagName === 'INPUT')
  assert.ok(toggle && done && input)
  assert.ok(nodes.some((node) => node.textContent === 'AI 请求人工操作'))
  assert.ok(nodes.some((node) => node.textContent === '请扫码并确认登录'))
  assert.equal(done.style.cssText.includes('display:none'), false)

  toggle.click()
  assert.equal(body.style.display, 'none')
  assert.equal(card.style.width, 'auto')
  assert.equal(toggle.textContent, '+')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  toggle.click()
  assert.equal(body.style.display, 'flex')
  assert.equal(card.style.width, '340px')
  assert.equal(toggle.textContent, '–')
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')

  input.value = '  已扫码  '
  done.click()
  assert.equal(bound.length, 1)
  assert.deepEqual(JSON.parse(bound[0]), { requestId: 'human-1', note: '已扫码' })
  assert.equal(done.disabled, true)
  assert.equal(done.textContent, '已提交…')
  done.click()
  assert.equal(bound.length, 1, 'a second click after submission is ignored')

  new Function('document', buildOverlayTeardownScript())(document)
  assert.equal(document.getElementById(OVERLAY_HOST_ID), null, 'teardown removes the whole shadow host')
})

test('clearAll removes every installed overlay and is harmless on an empty set', async () => {
  const events = []
  const human = new HumanBroker({ onEvent: (event) => events.push(event) })
  void human.ask('s1', 'one', { timeoutMs: 60_000 })
  void human.ask('s2', 'two', { timeoutMs: 60_000 })
  const pages = { s1: makePage(), s2: makePage() }
  const manager = { mode: 'headed', session: (id) => ({ id, page: pages[id] }), ensureSession: async (id) => ({ id, page: pages[id] }) }
  const overlay = new WindowOverlay({ manager, human, hub: { guestAvailable: () => false }, logger: { debug() {} } })
  await overlay.show('s1', human.snapshot('s1'))
  await overlay.show('s2', human.snapshot('s2'))
  assert.equal(overlay.has('s1'), true)
  assert.equal(overlay.has('s2'), true)
  await overlay.clearAll()
  assert.equal(overlay.has('s1'), false)
  assert.equal(overlay.has('s2'), false)
  for (const page of Object.values(pages)) {
    assert.ok(page.sent.some(([method]) => method === 'Runtime.removeBinding'))
    assert.ok(page.sent.some(([method]) => method === 'Runtime.evaluate' && method !== 'Runtime.bindingCalled'))
  }
  await overlay.clearAll()
  human.cancelAll('test cleanup')
})
