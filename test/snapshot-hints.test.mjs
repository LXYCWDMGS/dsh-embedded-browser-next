/**
 * The stable-handle rule for snapshot entries.
 *
 * The collectors run inside a browser and cannot be unit-tested; this rule can, and
 * it is the part that decides whether a caller gets a handle that survives the next
 * re-render or a positional path that dies with it.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { STABLE_SELECTOR_MAX, selectorHint } = await import('../lib/snapshot-hints.js')

test('an id wins over every other attribute', () => {
  assert.equal(selectorHint({ id: 'login-btn', testId: 'submit', name: 'user' }), '#login-btn')
})

test('data-testid is preferred over name', () => {
  assert.equal(selectorHint({ testId: 'submit-btn', name: 'user' }), '[data-testid="submit-btn"]')
})

test('name is the last resort', () => {
  assert.equal(selectorHint({ name: 'user' }), '[name="user"]')
})

test('nothing worth handing back yields no hint', () => {
  assert.equal(selectorHint({}), undefined)
  assert.equal(selectorHint(), undefined)
  assert.equal(selectorHint({ id: '', testId: '', name: '' }), undefined)
})

test('an over-long id is skipped in favour of a shorter attribute', () => {
  const longId = 'x'.repeat(STABLE_SELECTOR_MAX)
  assert.equal(selectorHint({ id: longId, name: 'q' }), '[name="q"]')
})

test('every candidate over the limit yields no hint', () => {
  const long = 'y'.repeat(STABLE_SELECTOR_MAX)
  assert.equal(selectorHint({ id: long, testId: long, name: long }), undefined)
})

test('the limit is inclusive', () => {
  // `#` plus this many characters is exactly the ceiling.
  const id = 'z'.repeat(STABLE_SELECTOR_MAX - 1)
  assert.equal(selectorHint({ id }).length, STABLE_SELECTOR_MAX)
})

test('an attribute value is quoted so the selector still parses', () => {
  assert.equal(selectorHint({ testId: 'a"b' }), '[data-testid="a\\"b"]')
  assert.equal(selectorHint({ name: 'a\\b' }), '[name="a\\\\b"]')
})
