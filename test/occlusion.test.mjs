/**
 * Occlusion feedback.
 *
 * `verified: false` alone tells the caller a click may have missed, which invites a
 * blind retry against the same dead point. These tests pin the shape and wording of
 * the replacement: what is on top, and what to do about it.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { occluderNode, occlusionNote } = await import('../lib/occlusion.js')

test('the covering node is normalized to tag/label/selector', () => {
  assert.deepEqual(occluderNode({ tag: 'DIV', label: 'Accept cookies', selector: '#consent' }), {
    tag: 'div',
    label: 'Accept cookies',
    selector: '#consent',
  })
})

test('an empty label and a selectorless node stay out of the answer', () => {
  assert.deepEqual(occluderNode({ tag: 'span', label: '', id: '' }), { tag: 'span' })
})

test('a raw id becomes a selector when the probe did not supply one', () => {
  assert.deepEqual(occluderNode({ tag: 'div', id: 'overlay' }), { tag: 'div', selector: '#overlay' })
})

test('the note names the obstruction and the next move', () => {
  const note = occlusionNote(occluderNode({ tag: 'div', label: 'Accept cookies', selector: '#consent' }))
  assert.match(note, /<div>/)
  assert.match(note, /Accept cookies/)
  assert.match(note, /先关掉/)
})

test('an unnamed obstruction does not produce empty quotes', () => {
  const note = occlusionNote(occluderNode({ tag: 'iframe' }))
  assert.match(note, /<iframe>/)
  assert.doesNotMatch(note, /“”/)
})
