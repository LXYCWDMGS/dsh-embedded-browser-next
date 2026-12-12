/**
 * The temp-directory screenshot sweep.
 *
 * This path only runs when the attachment service is unavailable, so nobody is
 * watching the directory: on a long-lived machine it accumulated one PNG per
 * capture until the temp volume filled. What must hold: the newest few survive, the
 * ancient are deleted, and files that are not ours are never touched.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { TEMP_SHOT_PREFIX, pruneTempScreenshots } = await import('../lib/temp-shots.js')

/** Create `count` matching files whose mtimes descend from now by one minute each. */
async function seed(dir, count) {
  const now = Date.now()
  const names = []
  for (let index = 0; index < count; index += 1) {
    const name = `${TEMP_SHOT_PREFIX}${now - index * 60_000}.png`
    const path = join(dir, name)
    await writeFile(path, 'png')
    const at = (now - index * 60_000) / 1000
    await utimes(path, at, at)
    names.push(name)
  }
  return names
}

test('the newest files survive and the rest are deleted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deb-shots-'))
  try {
    const names = await seed(dir, 15)
    const removed = await pruneTempScreenshots(dir, { keep: 10, maxAgeMs: 3_600_000 })
    assert.equal(removed.length, 5)
    const left = new Set(await readdir(dir))
    for (const name of names.slice(0, 10)) assert.ok(left.has(name), `${name} should have been kept`)
    for (const name of names.slice(10)) assert.ok(!left.has(name), `${name} should have been deleted`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an old file is deleted even when it is among the newest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deb-shots-'))
  try {
    const name = `${TEMP_SHOT_PREFIX}ancient.png`
    const path = join(dir, name)
    await writeFile(path, 'png')
    const old = (Date.now() - 7_200_000) / 1000
    await utimes(path, old, old)
    const removed = await pruneTempScreenshots(dir, { keep: 10, maxAgeMs: 3_600_000 })
    assert.deepEqual(removed.length, 1)
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('files that are not ours are never touched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deb-shots-'))
  try {
    await writeFile(join(dir, 'someone-else.png'), 'png')
    await writeFile(join(dir, `${TEMP_SHOT_PREFIX}notes.txt`), 'png')
    const removed = await pruneTempScreenshots(dir, { keep: 0, maxAgeMs: 0 })
    assert.deepEqual(removed, [])
    assert.equal((await readdir(dir)).length, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a directory that cannot be read is not an error', async () => {
  const removed = await pruneTempScreenshots(join(tmpdir(), 'deb-shots-does-not-exist'))
  assert.deepEqual(removed, [])
})
