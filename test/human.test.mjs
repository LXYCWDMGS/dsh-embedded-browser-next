/**
 * The human hand-over broker.
 *
 * Two sessions may wait on a person at the same time without superseding each
 * other, while a second request inside one session must replace the first — the
 * old behaviour let a stale dialog win, which for a login flow means the model
 * waits on a request nobody can see any more.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HumanBroker, handoverVia } from '../lib/human.js'

function broker() {
  const events = []
  return { human: new HumanBroker({ onEvent: (event) => events.push(event) }), events }
}

test('an outstanding request is visible per session and in the overview', () => {
  const { human } = broker()
  void human.ask('s1', 'log in')
  assert.equal(human.has('s1'), true)
  assert.equal(human.snapshot('s1').instruction, 'log in')
  assert.equal(human.snapshotAll().length, 1)
  assert.equal(human.snapshot('other'), undefined)
})

test('two sessions can wait at once without superseding each other', () => {
  const { human } = broker()
  void human.ask('s1', 'first')
  void human.ask('s2', 'second')
  assert.equal(human.snapshotAll().length, 2)
  assert.equal(human.snapshot('s1').instruction, 'first')
  assert.equal(human.snapshot('s2').instruction, 'second')
})

test('a second request in the same session supersedes the first', async () => {
  const { human } = broker()
  const first = human.ask('s1', 'first')
  const second = human.ask('s1', 'second')
  assert.equal((await first).status, 'superseded')
  assert.equal(human.snapshot('s1').instruction, 'second')
  human.done(human.snapshot('s1').id)
  assert.equal((await second).status, 'done')
})

test('done settles the waiter with the reply', async () => {
  const { human, events } = broker()
  const pending = human.ask('s1', 'type the code')
  const request = human.snapshot('s1')
  assert.equal(human.done(request.id, { reply: '123456' }), true)
  const outcome = await pending
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.reply, '123456')
  assert.equal(human.has('s1'), false)
  assert.ok(events.some((event) => event.type === 'human-done' && event.id === request.id))
})

test('done rejects an unknown or already settled id instead of resolving someone else', async () => {
  const { human } = broker()
  const pending = human.ask('s1', 'go')
  const request = human.snapshot('s1')
  assert.equal(human.done('human-999999'), false)
  human.done(request.id)
  await pending
  assert.equal(human.done(request.id), false)
})

test('a timeout resolves as timeout and clears the slot', async () => {
  const { human, events } = broker()
  // `ask()` unrefs its budget timer on purpose: a hand-over waiting on a person
  // must never hold the host process alive. That also means nothing else here
  // keeps this test process open, so a runner that reaches the end of the file
  // first reports the still-pending promise as cancelled instead of failing it
  // (seen on CI, node 22 on Linux: 5 cancelled, 0 failed, exit 1). Hold the
  // loop ourselves for the length of the budget rather than rely on luck.
  const hold = setTimeout(() => {}, 1_000)
  try {
    const pending = human.ask('s1', 'never answered', { timeoutMs: 20 })
    const outcome = await pending
    assert.equal(outcome.status, 'timeout')
    assert.equal(human.has('s1'), false)
    assert.ok(events.some((event) => event.type === 'human-timeout'))
  } finally {
    clearTimeout(hold)
  }
})

test('cancel clears the slot and reports the reason to the waiting call', async () => {
  const { human, events } = broker()
  const pending = human.ask('s1', 'cancelled')
  const request = human.snapshot('s1')
  assert.equal(human.cancel('s1', 'the tab was closed'), true)
  assert.equal((await pending).status, 'the tab was closed')
  assert.equal(human.has('s1'), false)
  assert.ok(
    events.some((event) => event.type === 'human-cancelled' && event.id === request.id && event.reason === 'the tab was closed'),
    'cancel emits its own event so an in-page banner can be torn down without waiting for a click',
  )
})

test('cancel on an idle session is a no-op', () => {
  const { human, events } = broker()
  assert.equal(human.cancel('nobody', 'nothing to do'), false)
  assert.equal(human.has('nobody'), false)
  assert.equal(events.length, 0)
})

test('cancelAll drops every outstanding request', async () => {
  const { human } = broker()
  const first = human.ask('s1', 'one')
  const second = human.ask('s2', 'two')
  assert.equal(human.cancelAll('browser stopped'), true)
  assert.equal((await first).status, 'browser stopped')
  assert.equal((await second).status, 'browser stopped')
  assert.equal(human.snapshotAll().length, 0)
})

test('a request without an explicit budget still reports its own timeout', () => {
  const { human } = broker()
  void human.ask('s1', 'default budget')
  const entry = human.snapshot('s1')
  assert.equal(entry.timeoutMs, 600_000)
  human.cancelAll('done')
})

test('handoverVia distinguishes a panel, a standalone window and a truly headless tab', () => {
  assert.equal(handoverVia({ panelSeen: true, mode: 'headed' }), 'panel', 'a mounted guest wins even in a headed process')
  assert.equal(handoverVia({ panelSeen: true, mode: 'headless' }), 'panel')
  assert.equal(handoverVia({ panelSeen: false, mode: 'headed' }), 'window', 'no guest + headed = the standalone window')
  assert.equal(handoverVia({ panelSeen: false, mode: 'headless' }), 'headless')
  assert.equal(handoverVia({ mode: undefined }), 'headless')
})
