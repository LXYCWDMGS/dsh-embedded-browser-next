/**
 * Where the diagnostic logs go.
 *
 * Both halves used to hard-code an absolute path inside the maintainer's own
 * work directory. On any other machine the directory did not exist, the write
 * threw, and the surrounding `try` swallowed it — so every trace silently
 * disappeared and the one feature meant to explain a silent failure was itself
 * silent. The default is now `$DSH_HOME/logs` (falling back to `~/.dsh/logs`),
 * and each file can still be relocated or disabled by its own variable.
 *
 * @module dsh-embedded-browser/lib/diagnostics
 */

import { appendFile, stat, writeFile } from 'node:fs/promises'
import { appendFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** `$DSH_HOME` when the host sets it, otherwise the documented default. */
export function homeDir() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return path.join(os.homedir(), '.dsh')
}

/**
 * Resolve one diagnostic file.
 *
 * The directory is created here because nothing else does: `appendFileSync` into
 * a missing directory throws `ENOENT`, every caller swallows it, and the whole
 * diagnostic feature disappears without a trace — the exact failure this module
 * was written to fix, reproduced one level up.
 *
 * @param name - file name inside the log directory.
 * @param envName - variable that relocates the file; the literal `off` disables it.
 * @returns an absolute path, or an empty string when the file is disabled.
 */
export function logFile(name, envName) {
  const override = process.env[envName]
  if (override === 'off') return ''
  if (typeof override === 'string' && override !== '') return override
  const dir = path.join(homeDir(), 'logs')
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* a later write reports the failure where it matters */
  }
  return path.join(dir, name)
}

/** Writers still holding unflushed lines, for the exit hook below. */
const OPEN_WRITERS = new Set()

/**
 * Flush every open writer synchronously.
 *
 * Registered on `exit` so the lines logged in the last 250 ms of a run — the ones
 * that describe why it ended — are not lost. `appendFileSync` is the only option
 * there: the event loop no longer runs promises.
 */
function flushAll() {
  for (const writer of OPEN_WRITERS) {
    try {
      writer.flush()
    } catch {
      /* best effort at exit */
    }
  }
}

process.once('exit', flushAll)

/**
 * How many writers still hold an exit-hook reference.
 *
 * Exported for tests: a writer that is closed but never released would keep its
 * buffer (and its file handle) alive until the process ends.
 */
export function openWriterCount() {
  return OPEN_WRITERS.size
}

/**
 * A buffered appender for one diagnostic file.
 *
 * The first version wrote every line with `appendFileSync` after a `statSync`, per
 * call. That is a blocking syscall pair on the path of a **frame stream**: a busy
 * page produced hundreds of lines a second and the writes showed up as jitter in
 * the very thing the log was measuring. Lines are now collected in memory and
 * written once per {@link LogWriterOptions.flushMs}, with the rotation check done
 * once per {@link LogWriterOptions.checkEvery} bytes instead of per line.
 *
 * Every failure is swallowed: a diagnostic must never affect the plugin.
 *
 * @param file - absolute path, or an empty string to disable (returned writer is inert).
 * @param options - flush interval, rotation ceiling, and how often to re-check size.
 * @returns `{ write, flush, close }`; `write` takes a complete line including newline.
 */
export function createLogWriter(file, options = {}) {
  const inert = { write() {}, flush() {}, close() {} }
  if (typeof file !== 'string' || file === '') return inert
  const flushMs = Math.max(0, Number(options.flushMs ?? 250))
  const rotateBytes = Math.max(1, Number(options.rotateBytes ?? 1024 * 1024))
  const checkEvery = Math.max(1, Number(options.checkEvery ?? 64 * 1024))

  let queue = ''
  let queuedBytes = 0
  let sinceSizeCheck = 0
  /** Known file size; `undefined` means "ask the filesystem before the next write". */
  let knownSize
  let timer
  let draining = false
  let closed = false

  const schedule = () => {
    if (closed || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void drain()
    }, flushMs)
    timer.unref?.()
  }

  async function drain() {
    if (draining || queue === '') return
    draining = true
    const payload = queue
    const bytes = queuedBytes
    queue = ''
    queuedBytes = 0
    try {
      if (knownSize === undefined) {
        try {
          knownSize = (await stat(file)).size
        } catch {
          knownSize = 0
        }
      }
      // Rotation is a truncate, not a rename: one file per diagnostic is the
      // documented contract, and readers tail it.
      if (knownSize + bytes > rotateBytes) {
        await writeFile(file, '')
        knownSize = 0
      }
      await appendFile(file, payload)
      knownSize += bytes
    } catch {
      /* disk full, read-only directory: drop the batch */
    } finally {
      draining = false
      if (queue !== '') schedule()
    }
  }

  const writer = {
    /** Queue one complete line (including its newline). */
    write(line) {
      if (closed || typeof line !== 'string' || line === '') return
      queue += line
      const bytes = Buffer.byteLength(line)
      queuedBytes += bytes
      sinceSizeCheck += bytes
      if (sinceSizeCheck >= checkEvery) {
        sinceSizeCheck = 0
        // Force one `stat` so the rotation ceiling tracks what is really on disk.
        knownSize = undefined
      }
      schedule()
    },
    /** Write whatever is queued, synchronously, for process exit. */
    flush() {
      if (queue === '') return
      const payload = queue
      queue = ''
      queuedBytes = 0
      try {
        appendFileSync(file, payload)
      } catch {
        /* best effort at exit */
      }
    },
    /** Stop accepting lines and timers, and release the exit hook's reference. */
    close() {
      closed = true
      OPEN_WRITERS.delete(writer)
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    },
  }
  OPEN_WRITERS.add(writer)
  return writer
}
