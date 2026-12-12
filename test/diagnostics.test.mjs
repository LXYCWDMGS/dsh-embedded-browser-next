/**
 * The diagnostic log locations.
 *
 * These used to be absolute paths under the maintainer's own work directory,
 * which made every trace silently vanish on any other machine. The tests pin the
 * resolution order so that regression cannot come back quietly.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createLogWriter, homeDir, logFile, openWriterCount } from '../lib/diagnostics.js'

/** Run `fn` with `vars` applied, restoring the previous values afterwards. */
function withEnv(vars, fn) {
  const saved = new Map()
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return fn()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('DSH_HOME wins over the documented default', () => {
  withEnv({ DSH_HOME: path.join('X:', 'harness') }, () => {
    assert.equal(homeDir(), path.join('X:', 'harness'))
  })
})

test('without DSH_HOME the home is ~/.dsh', () => {
  withEnv({ DSH_HOME: undefined }, () => {
    assert.equal(homeDir(), path.join(os.homedir(), '.dsh'))
  })
})

test('an empty DSH_HOME is ignored rather than used as the cwd', () => {
  withEnv({ DSH_HOME: '' }, () => {
    assert.equal(homeDir(), path.join(os.homedir(), '.dsh'))
  })
})

test('a log file defaults to <home>/logs/<name>', () => {
  withEnv({ DSH_HOME: path.join('X:', 'harness'), DSH_BROWSER_BOOT_LOG: undefined }, () => {
    assert.equal(logFile('browser-boot.log', 'DSH_BROWSER_BOOT_LOG'), path.join('X:', 'harness', 'logs', 'browser-boot.log'))
  })
})

test('the environment variable relocates the file', () => {
  withEnv({ DSH_BROWSER_BOOT_LOG: path.join('X:', 'elsewhere', 'trace.log') }, () => {
    assert.equal(logFile('browser-boot.log', 'DSH_BROWSER_BOOT_LOG'), path.join('X:', 'elsewhere', 'trace.log'))
  })
})

test('the literal "off" disables the file instead of naming one', () => {
  withEnv({ DSH_BROWSER_BOOT_LOG: 'off' }, () => {
    assert.equal(logFile('browser-boot.log', 'DSH_BROWSER_BOOT_LOG'), '')
  })
})

test('an empty override falls back to the default rather than writing nowhere', () => {
  withEnv({ DSH_HOME: path.join('X:', 'harness'), DSH_BROWSER_BOOT_LOG: '' }, () => {
    assert.equal(logFile('browser-boot.log', 'DSH_BROWSER_BOOT_LOG'), path.join('X:', 'harness', 'logs', 'browser-boot.log'))
  })
})

/**
 * The buffered writer.
 *
 * It replaced a `statSync` + `appendFileSync` pair per line, on the path of a frame
 * stream — the writes showed up as jitter in the frame rate the log was measuring.
 * What must not regress: lines are batched, the ceiling truncates, and a writer that
 * cannot reach its file is invisible.
 */
const tempDir = () => mkdtemp(path.join(os.tmpdir(), 'deb-log-'))

test('a disabled file yields a writer that does nothing', () => {
  const writer = createLogWriter('')
  writer.write('ignored\n')
  writer.flush()
  writer.close()
})

test('queued lines land on disk in order when flushed', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'trace.log')
  // A long flush interval so only the explicit flush can have written anything.
  const writer = createLogWriter(file, { flushMs: 60_000 })
  try {
    writer.write('one\n')
    writer.write('two\n')
    writer.flush()
    assert.equal(await readFile(file, 'utf8'), 'one\ntwo\n')
  } finally {
    writer.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('the writer rotates by truncating at its ceiling', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'stream.log')
  await writeFile(file, 'x'.repeat(100))
  const writer = createLogWriter(file, { flushMs: 20, rotateBytes: 50, checkEvery: 10 })
  try {
    writer.write(`${'y'.repeat(60)}\n`)
    await new Promise((resolve) => setTimeout(resolve, 150))
    const text = await readFile(file, 'utf8')
    assert.doesNotMatch(text, /x{100}/, 'the old content must be gone after rotation')
    assert.match(text, /y{60}/, 'and the new line must be there')
  } finally {
    writer.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('the ceiling is not applied below it', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'stream.log')
  await writeFile(file, 'keep-me\n')
  const writer = createLogWriter(file, { flushMs: 20, rotateBytes: 1024, checkEvery: 10 })
  try {
    writer.write('more\n')
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(await readFile(file, 'utf8'), 'keep-me\nmore\n')
  } finally {
    writer.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a writer that cannot reach its file stays silent', async () => {
  const dir = await tempDir()
  // The parent directory does not exist: every write fails, and that must not throw.
  const writer = createLogWriter(path.join(dir, 'missing', 'x.log'), { flushMs: 10 })
  try {
    writer.write('lost\n')
    await new Promise((resolve) => setTimeout(resolve, 100))
    writer.flush()
  } finally {
    writer.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a closed writer lets go of its exit-hook reference', async () => {
  const dir = await tempDir()
  const before = openWriterCount()
  const writer = createLogWriter(path.join(dir, 'x.log'), { flushMs: 60_000 })
  assert.equal(openWriterCount(), before + 1, 'an open writer is held for the exit flush')
  writer.close()
  assert.equal(openWriterCount(), before, 'and released once it is closed')
  await rm(dir, { recursive: true, force: true })
})

test('a disabled file is never registered', () => {
  const before = openWriterCount()
  createLogWriter('').close()
  assert.equal(openWriterCount(), before)
})
