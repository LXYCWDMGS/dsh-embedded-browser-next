/**
 * Chrome switch assembly.
 *
 * Two copies of the same switch make Chrome exit at startup, and `extraArgs` is
 * written by hand — the exact place a duplicate gets typed. The regression this
 * guards is real: the built-in flags were added before `extraArgs` was merged, so
 * the de-duplication never saw the user's copies.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { appendUniqueArgs } = await import('../lib/chrome-args.js')

test('a switch the base list already carries is not added twice', () => {
  const args = ['--no-first-run', '--disable-component-update']
  appendUniqueArgs(args, ['--disable-component-update', '--disable-sync'])
  assert.deepEqual(args, ['--no-first-run', '--disable-component-update', '--disable-sync'])
})

test('duplicates inside the extra list collapse too', () => {
  const args = []
  appendUniqueArgs(args, ['--disable-gpu', '--disable-gpu'])
  assert.deepEqual(args, ['--disable-gpu'])
})

test('order is preserved so a later switch still overrides', () => {
  const args = ['--window-size=1440,900']
  appendUniqueArgs(args, ['--window-size=800,600'])
  assert.deepEqual(args, ['--window-size=1440,900', '--window-size=800,600'])
})

test('a malformed configuration is ignored rather than fatal', () => {
  const args = ['--no-first-run']
  appendUniqueArgs(args, undefined)
  appendUniqueArgs(args, 'not-an-array')
  appendUniqueArgs(args, [42, '', null])
  assert.deepEqual(args, ['--no-first-run'])
})

test('the sink argument is returned for chaining', () => {
  const args = []
  assert.equal(appendUniqueArgs(args, ['--a']), args)
})
