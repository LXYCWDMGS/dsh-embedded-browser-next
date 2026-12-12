/**
 * Guards for the backend router — the thing that decides which browser answers a
 * tool call.
 *
 * The distinction it enforces is the whole point of the native panel:
 *
 *  - a mounted panel is a real Chromium window. Sites treat it as a person, its
 *    logins are the human's logins, and it is the page on screen. Baidu answers the
 *    headless tab with a slider CAPTCHA and the panel with a normal result page.
 *  - the headless tab is fast, always available, and invisible — it must stay the
 *    fallback, never the default.
 *
 * What must not regress:
 *  - no panel mounted  → the headless tab answers (never an error)
 *  - panel mounted     → the panel answers
 *  - the panel says it cannot do a thing  → fall back, because that is a capability
 *    gap, not a page fact
 *  - the panel reports a real failure ("no element matches #x") → surface it. A
 *    silent fallback would return a confident answer from a *different page*.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// Keep the tests from appending to the real diagnostic log.
process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { createBrowserRouter } = await import('../lib/router.js')

/** A manager that records which methods were called and answers plainly. */
function makeManager(overrides = {}) {
  const calls = []
  const base = {
    navSeq: 3,
    status: async () => ({ running: true }),
    pageInfo: async (sessionId) => {
      calls.push(['pageInfo', sessionId])
      return { url: 'cdp://tab', title: 'cdp' }
    },
    snapshot: async (sessionId, options) => {
      calls.push(['snapshot', sessionId, options])
      return { url: 'cdp://tab', title: 'cdp', elements: [], text: '' }
    },
    click: async (sessionId, target, options) => {
      calls.push(['click', sessionId, target, options])
      return { x: 1, y: 2, verified: true }
    },
    clickSelector: async (sessionId, selector, options) => {
      calls.push(['click', sessionId, { selector }, options])
      return { x: 1, y: 2, verified: true }
    },
    clickText: async (sessionId, text) => {
      calls.push(['click', sessionId, { text }, {}])
      return { x: 1, y: 2, verified: true, index: 0 }
    },
    screenshot: async () => ({ data: Buffer.from('cdp'), mediaType: 'image/png' }),
    ...overrides,
  }
  return { manager: base, calls }
}

/** A hub whose guest answers through `handler`. */
function makeHub(handler) {
  const calls = []
  /** `[method, timeoutMs]` per call — the fast-fail budget the router asked for. */
  const budgets = []
  return {
    calls,
    budgets,
    guestAvailable: (sessionId) => sessionId === 'native',
    callGuest: async (sessionId, method, params, options) => {
      calls.push([method, params])
      budgets.push([method, options?.timeoutMs])
      return await handler(method, params)
    },
  }
}

test('with no panel mounted the headless tab answers', async () => {
  const { manager, calls } = makeManager()
  const router = createBrowserRouter({ manager, hub: makeHub(async () => ({})) })
  const info = await router.pageInfo('headless-only')
  assert.equal(info.url, 'cdp://tab')
  assert.deepEqual(calls, [['pageInfo', 'headless-only']])
})

test('a mounted panel answers instead of the headless tab', async () => {
  const { manager, calls } = makeManager()
  const hub = makeHub(async (method) => (method === 'pageInfo' ? { url: 'guest://page', title: 'guest' } : {}))
  const router = createBrowserRouter({ manager, hub })
  const info = await router.pageInfo('native')
  assert.equal(info.url, 'guest://page', 'the panel is the page the human is looking at')
  assert.equal(info.via, 'panel', 'every page read says which browser produced it')
  assert.deepEqual(calls, [], 'and the headless tab is not touched')
})

test('a capability gap falls back, a real failure does not', async () => {
  const { manager, calls } = makeManager()
  const hub = makeHub(async (method) => {
    if (method === 'click') throw new Error('guest cannot do "click"')
    if (method === 'snapshot') throw new Error('no element matches "#missing"')
    return {}
  })
  const router = createBrowserRouter({ manager, hub })

  const clicked = await router.clickSelector('native', '#go', {})
  assert.equal(clicked.verified, true)
  assert.deepEqual(calls.at(-1), ['click', 'native', { selector: '#go' }, {}], 'the headless tab took over')

  await assert.rejects(
    () => router.snapshot('native', {}),
    /no element matches/,
    'a real page fact must surface, not be retried against a different page',
  )
})

test('the panel receives the same target shapes the tool layer uses', async () => {
  const { manager } = makeManager()
  const hub = makeHub(async () => ({ x: 5, y: 6, verified: true }))
  const router = createBrowserRouter({ manager, hub })

  await router.click('native', { index: 4 }, { double: true })
  await router.fill('native', { selector: '#email' }, 'a@b.c')
  await router.scroll('native', 'down', { pixels: 300 })

  assert.deepEqual(hub.calls[0], ['click', { index: 4, double: true }])
  assert.deepEqual(hub.calls[1], ['fill', { selector: '#email', text: 'a@b.c' }])
  assert.deepEqual(hub.calls[2], ['scroll', { direction: 'down', pixels: 300 }])
})

test('a panel screenshot is translated into bytes the tool layer can hand over', async () => {
  const { manager } = makeManager()
  const png = Buffer.from('fake-png-bytes')
  const hub = makeHub(async () => ({ dataUrl: `data:image/png;base64,${png.toString('base64')}` }))
  const router = createBrowserRouter({ manager, hub })

  const shot = await router.screenshot('native', {})
  assert.equal(shot.mediaType, 'image/png')
  assert.equal(shot.data.toString('utf8'), 'fake-png-bytes')
})

test('a clipped screenshot stays on the headless tab, which can actually clip', async () => {
  const { manager } = makeManager()
  const hub = makeHub(async () => ({ dataUrl: 'data:image/png;base64,AAAA' }))
  const router = createBrowserRouter({ manager, hub })

  const shot = await router.screenshot('native', { selector: '#cover' })
  assert.equal(shot.data.toString('utf8'), 'cdp', 'the panel only captures its viewport')
})

test('the AI navigation counter is read from the manager, never shadowed', () => {
  const { manager } = makeManager()
  const router = createBrowserRouter({ manager, hub: makeHub(async () => ({})) })
  assert.equal(router.navSeq, 3)
  manager.navSeq = 9
  assert.equal(router.navSeq, 9, 'state pushes must see the live counter')
})

test('snapshot passes maxElements and maxChars through to the panel', async () => {
  const { manager, calls } = makeManager()
  const hub = makeHub(async () => ({ elements: [], total: 0 }))
  const router = createBrowserRouter({ manager, hub })

  await router.snapshot('native', { maxElements: 15, maxChars: 500 })
  assert.deepEqual(hub.calls[0], ['snapshot', { maxElements: 15, maxChars: 500 }])

  // The headless tab has to honour the same two knobs, or the limit silently
  // changes the moment the panel is closed.
  await router.snapshot('headless-only', { maxElements: 15, maxChars: 500 })
  assert.deepEqual(calls.at(-1), ['snapshot', 'headless-only', { maxElements: 15, maxChars: 500 }])
})

test('a click by visible text happens in the panel, not in the invisible tab', async () => {
  const { manager, calls } = makeManager()
  const hub = makeHub(async () => ({ label: '点我计数', verified: true }))
  const router = createBrowserRouter({ manager, hub })

  const clicked = await router.clickText('native', '点我计数')
  assert.equal(clicked.label, '点我计数')
  assert.deepEqual(hub.calls[0], ['clickText', { text: '点我计数' }])
  assert.deepEqual(calls, [], 'the headless tab must not receive a label click')

  const gap = createBrowserRouter({
    manager,
    hub: makeHub(async () => {
      throw new Error('guest cannot do "clickText"')
    }),
  })
  await gap.clickText('native', '点我计数')
  assert.deepEqual(calls.at(-1), ['click', 'native', { text: '点我计数' }, {}], 'an old panel still gets headless help')
})

test('httpFetch runs on the panel so it carries the shared login', async () => {
  const { manager, calls } = makeManager()
  const hub = makeHub(async () => ({ ok: true, status: 200, body: 'from the panel' }))
  const router = createBrowserRouter({ manager, hub })

  const response = await router.httpFetch('native', { url: 'https://example.test/api' })
  assert.equal(response.body, 'from the panel')
  assert.deepEqual(hub.calls[0], ['http', { url: 'https://example.test/api' }])
  assert.deepEqual(calls, [])
})

test('a drag resolves both endpoints in the panel', async () => {
  const { manager, calls } = makeManager()
  const hub = makeHub(async () => ({ from: { found: true }, to: { found: true } }))
  const router = createBrowserRouter({ manager, hub })

  await router.drag('native', { selector: '#dragsrc' }, { index: 7 })
  assert.deepEqual(hub.calls[0], ['drag', { from: { selector: '#dragsrc' }, to: { index: 7 } }])
  assert.deepEqual(calls, [], 'a drag the human cannot see is not a demo')
})

test('upload reads the bytes in node and hands them to the panel as files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'deb-upload-'))
  const file = join(directory, 'ping.json')
  await writeFile(file, '{"ok":true}')
  try {
    const { manager, calls } = makeManager()
    const hub = makeHub(async () => ({ files: ['ping.json (11B)'] }))
    const router = createBrowserRouter({ manager, hub })

    const result = await router.upload('native', { selector: '#file' }, [file])
    assert.deepEqual(result.files, ['ping.json (11B)'])
    const [method, params] = hub.calls[0]
    assert.equal(method, 'upload')
    assert.deepEqual(params.target, { selector: '#file' })
    assert.equal(params.files[0].name, 'ping.json', 'the page must see a real filename')
    assert.equal(params.files[0].type, 'application/json')
    assert.equal(Buffer.from(params.files[0].base64, 'base64').toString('utf8'), '{"ok":true}', 'and real bytes')
    assert.deepEqual(calls, [])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a download runs in the panel and lands on disk', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'deb-dl-router-'))
  try {
    const { manager } = makeManager()
    const hub = makeHub(async () => ({ ok: true, base64: Buffer.from('hello').toString('base64'), name: 'note.txt', size: 5 }))
    const router = createBrowserRouter({ manager, hub })

    const saved = await router.download('native', { url: 'https://example.test/note.txt', downloadPath: directory })
    assert.equal(saved.via, 'panel', 'the page fetched it, with the page’s own cookies')
    assert.equal(saved.name, 'note.txt')
    assert.equal(await readFile(saved.path, 'utf8'), 'hello')
    assert.equal(hub.calls[0][0], 'download')
  } finally {
    // Windows can hold a freshly written file for a moment (indexer, AV); a failed
    // cleanup must not turn a passing assertion into a red test.
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
})

test('download without a url keeps its old meaning: set the directory', async () => {
  const seen = []
  const { manager } = makeManager({
    setDownloadPath: async (dir) => {
      seen.push(dir)
      return { downloadPath: dir }
    },
  })
  const router = createBrowserRouter({ manager, hub: makeHub(async () => ({})) })

  const result = await router.download('native', { downloadPath: 'D:/tmp/dl' })
  assert.deepEqual(result, { downloadPath: 'D:/tmp/dl' })
  assert.deepEqual(seen, ['D:/tmp/dl'], 'no url means no fetch, exactly as before')
})

test('status reports the panel as the page the tools answer from', async () => {
  const { manager } = makeManager({
    status: async () => ({
      running: true,
      mode: 'headless',
      session: { open: true, url: 'cdp://tab', title: 'cdp', viewport: { width: 1440, height: 900 } },
    }),
  })
  const hub = makeHub(async (method) => (method === 'info' ? { url: 'http://panel/page', title: 'panel', w: 701, h: 921 } : {}))
  const router = createBrowserRouter({ manager, hub })

  const status = await router.status('native')
  // The headless tab's 1440×900 on a 700 px panel is what made "which browser am I
  // looking at?" unanswerable from the tool output.
  assert.deepEqual(status.session.viewport, { width: 701, height: 921 })
  assert.equal(status.session.url, 'http://panel/page')
  assert.equal(status.session.via, 'panel')
  assert.equal(status.mode, 'panel')
  assert.equal(status.via, 'panel')
  assert.equal(status.hint, undefined, 'an open panel needs no excuse')

  const plain = await router.status('headless-only')
  assert.deepEqual(plain.session.viewport, { width: 1440, height: 900 }, 'no panel, nothing rewritten')
  assert.equal(plain.session.via, 'headless')
  assert.equal(plain.via, 'headless')
  assert.match(plain.hint, /headless tab/, 'a closed panel must announce itself, not be inferred')
})

test('a coordinate click reaches the panel as x and y', async () => {
  const { manager } = makeManager()
  const hub = makeHub(async () => ({ x: 180, y: 202, verified: true, inFrame: true }))
  const router = createBrowserRouter({ manager, hub })

  const result = await router.clickPoint('native', { x: 180, y: 202 }, { double: true })

  // The panel takes the same method as a selector click: one dispatch path, so a
  // coordinate click cannot quietly miss the zoom mapping or the hit report.
  assert.deepEqual(hub.calls, [['click', { x: 180, y: 202, double: true }]])
  assert.equal(result.inFrame, true, 'the answer must say the point belonged to a frame')
})

test('with no panel the coordinate paths go to the headless tab', async () => {
  const seen = []
  const { manager } = makeManager({
    clickPoint: async (sessionId, point, options) => {
      seen.push(['clickPoint', sessionId, point, options])
      return { x: point.x, y: point.y, hit: 'iframe', inFrame: true }
    },
    hoverPoint: async (sessionId, point) => {
      seen.push(['hoverPoint', sessionId, point])
      return { x: point.x, y: point.y, hovered: true }
    },
    typePoint: async (sessionId, point, text, options) => {
      seen.push(['typePoint', sessionId, point, text, options])
      return { x: point.x, y: point.y, typed: text }
    },
  })
  const router = createBrowserRouter({ manager, hub: makeHub(async () => ({})) })

  await router.clickPoint('headless-only', { x: 10, y: 20 }, { double: false })
  await router.hoverPoint('headless-only', { x: 11, y: 21 })
  await router.typePoint('headless-only', { x: 12, y: 22 }, 'hi', { submit: true })

  assert.deepEqual(seen, [
    ['clickPoint', 'headless-only', { x: 10, y: 20 }, { double: false }],
    ['hoverPoint', 'headless-only', { x: 11, y: 21 }],
    ['typePoint', 'headless-only', { x: 12, y: 22 }, 'hi', { submit: true }],
  ])
})

test('coordinate hover and type keep their shapes on the panel path', async () => {
  const { manager } = makeManager()
  const hub = makeHub(async () => ({ hovered: true }))
  const router = createBrowserRouter({ manager, hub })

  await router.hoverPoint('native', { x: 5, y: 6 })
  await router.typePoint('native', { x: 7, y: 8 }, 'abc', { submit: true })

  assert.deepEqual(hub.calls, [
    ['hover', { x: 5, y: 6 }],
    ['type', { x: 7, y: 8, text: 'abc', submit: true }],
  ])
})

test('a panel click that lands on a cross-origin frame says the input was lost', async () => {
  const { manager } = makeManager()
  // 面板里跨域 frame 收不到输入（宿主 Electron 的站点隔离），所以这一下会返回
  // verified:true 却什么都没发生 —— 必须带一句说明，否则调用方会以为弹窗被处理了。
  const hub = makeHub(async () => ({ x: 180, y: 202, verified: true, hit: 'iframe', inFrame: true, frameReadable: false }))
  const router = createBrowserRouter({ manager, hub })

  const lost = await router.clickPoint('native', { x: 180, y: 202 }, {})
  assert.equal(lost.inFrame, true)
  assert.match(String(lost.note), /跨域 frame 收不到输入/, 'the panel must admit the click could not be delivered')
  assert.match(String(lost.note), /screenshot/, 'and say what can be done instead')

  // 同源 frame 是可点的，这时候不该挂提示（否则每一下都响一声，提示就没人看）。
  const { manager: manager2 } = makeManager()
  const hub2 = makeHub(async () => ({ x: 180, y: 202, verified: true, hit: 'iframe', inFrame: true, frameReadable: true }))
  const router2 = createBrowserRouter({ manager: manager2, hub: hub2 })
  const fine = await router2.clickPoint('native', { x: 180, y: 202 }, {})
  assert.equal(fine.note, undefined)

  // 无头那台开了站点隔离关闭（0.10.6），打中了就不该有提示。
  const { manager: manager3 } = makeManager({
    clickPoint: async () => ({ x: 1, y: 2, hit: 'iframe', inFrame: true }),
  })
  const router3 = createBrowserRouter({ manager: manager3, hub: makeHub(async () => ({})) })
  const headless = await router3.clickPoint('headless-only', { x: 1, y: 2 }, {})
  assert.equal(headless.note, undefined)
})

/**
 * Fast-fail budgets.
 *
 * One 30 s ceiling for every method made a dead panel look like a dead browser: a
 * `pageInfo` that answers in milliseconds still cost half a minute to learn it was
 * never going to answer. The budget now follows the work each method does.
 */
test('each method gets a budget matched to its work', async () => {
  const { manager } = makeManager()
  const hub = makeHub(async () => ({}))
  const router = createBrowserRouter({ manager, hub })

  await router.pageInfo('native')
  await router.click('native', 3)
  await router.navigate('native', 'https://example.com')
  await router.scroll('native', 'down', {})

  assert.deepEqual(hub.budgets, [
    ['pageInfo', 4_000],
    ['click', 6_000],
    ['navigate', 15_000],
    ['scroll', 6_000],
  ])
})

test('a waitFor outlives the budget its caller asked for', async () => {
  const { manager } = makeManager()
  const hub = makeHub(async () => ({}))
  const router = createBrowserRouter({ manager, hub })

  await router.waitFor('native', { op: 'delay', ms: 50, timeoutMs: 30_000 })
  await router.waitFor('native', { op: 'delay', ms: 50 })

  assert.deepEqual(hub.budgets, [
    ['waitFor', 32_000],
    ['waitFor', 15_000],
  ])
})

test('a timed-out panel names the method, budget and surface instead of falling back', async () => {
  const { manager, calls } = makeManager()
  const hub = {
    guestAvailable: () => true,
    callGuest: async (_sessionId, method, _params, options) => {
      throw new Error(
        `guest timeout: ${method} did not answer in ${options.timeoutMs} ms (is the panel busy with a dialog?)`,
      )
    },
  }
  const router = createBrowserRouter({ manager, hub })

  await assert.rejects(router.pageInfo('native'), (error) => {
    assert.equal(error.code, 'guest-timeout')
    assert.equal(error.method, 'pageInfo')
    assert.equal(error.timeoutMs, 4_000)
    assert.equal(error.layer, 'sidebar')
    assert.match(error.message, /pageInfo/)
    assert.match(error.message, /4000 ms/)
    assert.match(error.message, /layer=sidebar/)
    return true
  })
  // A panel timeout is a fact about the panel: answering from the headless tab
  // would describe a different browser and hide the problem.
  assert.deepEqual(calls, [], 'a timeout must not be retried on the other browser')
})
