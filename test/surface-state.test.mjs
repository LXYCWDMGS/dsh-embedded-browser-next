/**
 * Surface tracking.
 *
 * `layer` rides on every answer because coordinates and logins mean different
 * things on the sidebar, a floating panel, a real window and the invisible headless
 * tab. `layerChanged` + `layerNote` are the one-time alarm when the page moves —
 * exactly once, because a note repeated on every call is noise the model pays for.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { LAYER_NOTE, createSurfaceState } = await import('../lib/surface-state.js')

test('the first answer carries the layer but no move notice', () => {
  const surface = createSurfaceState()
  const answer = surface.decorate('s', 'sidebar', { url: 'x' })
  assert.deepEqual(answer, { url: 'x', layer: 'sidebar' })
})

test('a second answer on the same surface says nothing extra', () => {
  const surface = createSurfaceState()
  surface.decorate('s', 'sidebar', {})
  const answer = surface.decorate('s', 'sidebar', { url: 'y' })
  // Unchanged surface: the answer is passed through untouched. The router's
  // `pageInfo` adds `layer` itself, which is where a caller reads it from.
  assert.deepEqual(answer, { url: 'y' })
  assert.equal(answer.layer, undefined)
  assert.equal(answer.layerChanged, undefined)
})

test('a move is announced once, with the note for the new surface', () => {
  const surface = createSurfaceState()
  surface.decorate('s', 'sidebar', {})
  const moved = surface.decorate('s', 'window', {})
  assert.equal(moved.layer, 'window')
  assert.equal(moved.layerChanged, 'sidebar → window')
  assert.equal(moved.layerNote, LAYER_NOTE.window)
  // And only once: the next answer on the new surface is quiet again.
  const next = surface.decorate('s', 'window', {})
  assert.equal(next.layerChanged, undefined)
  assert.equal(next.layerNote, undefined)
})

test('every surface has a note', () => {
  for (const layer of ['sidebar', 'float', 'window', 'headless']) {
    assert.equal(typeof LAYER_NOTE[layer], 'string')
    assert.ok(LAYER_NOTE[layer].length > 0, `${layer} must explain itself`)
  }
})

test('an answer that cannot carry the fact is returned untouched', () => {
  const surface = createSurfaceState()
  assert.equal(surface.decorate('s', 'sidebar', null), null)
  assert.equal(surface.decorate('s', 'sidebar', 'text'), 'text')
  const list = [1, 2]
  assert.equal(surface.decorate('s', 'sidebar', list), list)
})

test('sessions are tracked independently', () => {
  const surface = createSurfaceState()
  surface.decorate('a', 'sidebar', {})
  const firstForB = surface.decorate('b', 'headless', {})
  assert.equal(firstForB.layer, 'headless')
  assert.equal(firstForB.layerChanged, undefined, 'another session has its own history')
  assert.equal(surface.size, 2)
})

test('forget makes the next answer look like a first one', () => {
  const surface = createSurfaceState()
  surface.decorate('s', 'sidebar', {})
  surface.forget('s')
  assert.equal(surface.size, 0)
  const answer = surface.decorate('s', 'window', {})
  assert.equal(answer.layer, 'window')
  assert.equal(answer.layerChanged, undefined)
})
