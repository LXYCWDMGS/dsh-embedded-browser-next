/**
 * The settle helpers decide what an action answers *besides* "ok".
 *
 * These are pure on purpose: the tool layer imports the DSH host and cannot load
 * under `node --test`, so the behaviour that decides whether a click "changed the
 * page" is tested here rather than only exercised in production.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { DEFAULT_SETTLE_MS, MAX_SETTLE_MS, diffIdentity, identityOf, pause, settleDelay } = await import(
  '../lib/settle.js'
)

test('identityOf keeps a readable url and title', () => {
  assert.deepEqual(identityOf({ url: 'https://a.test/x', title: 'A', viewport: { width: 10 } }), {
    url: 'https://a.test/x',
    title: 'A',
  })
  assert.deepEqual(identityOf({ url: 'https://a.test/x' }), { url: 'https://a.test/x' })
  assert.deepEqual(identityOf({ title: 'A' }), { title: 'A' })
})

test('identityOf refuses anything that is not a page answer', () => {
  assert.equal(identityOf(null), undefined)
  assert.equal(identityOf(undefined), undefined)
  assert.equal(identityOf('https://a.test'), undefined)
  assert.equal(identityOf({}), undefined)
  assert.equal(identityOf({ url: 42, title: false }), undefined)
})

test('diffIdentity reports the new identity when the page moved', () => {
  const before = { url: 'https://a.test/login', title: 'Login' }
  assert.deepEqual(diffIdentity(before, { url: 'https://a.test/home', title: 'Login' }), {
    url: 'https://a.test/home',
    title: 'Login',
  })
  assert.deepEqual(diffIdentity(before, { url: 'https://a.test/login', title: 'Home' }), {
    url: 'https://a.test/login',
    title: 'Home',
  })
})

test('diffIdentity stays quiet when nothing moved', () => {
  const page = { url: 'https://a.test/', title: 'A' }
  assert.equal(diffIdentity(page, { ...page }), undefined)
})

test('diffIdentity never claims a change it cannot prove', () => {
  // An unreadable "before" means we do not know, and a confident `changed` that is
  // really "unknown" is worse than saying nothing.
  assert.equal(diffIdentity(undefined, { url: 'https://a.test/', title: 'A' }), undefined)
  assert.equal(diffIdentity({ url: 'https://a.test/', title: 'A' }, undefined), undefined)
})

test('settleDelay clamps the configured pause', () => {
  assert.equal(settleDelay(undefined), DEFAULT_SETTLE_MS)
  assert.equal(settleDelay({}), DEFAULT_SETTLE_MS)
  assert.equal(settleDelay({ settleDelayMs: 0 }), 0, 'tests set 0 so they measure the action, not the pause')
  assert.equal(settleDelay({ settleDelayMs: -100 }), 0)
  assert.equal(settleDelay({ settleDelayMs: 999_999 }), MAX_SETTLE_MS)
  assert.equal(settleDelay({ settleDelayMs: 'soon' }), DEFAULT_SETTLE_MS)
})

test('pause(0) resolves without waiting on a timer', async () => {
  const started = Date.now()
  await pause(0)
  assert.ok(Date.now() - started < 1_000, 'a zero settle must not delay the answer')
})
