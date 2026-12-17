/**
 * Audible cue for an `ask_human` request.
 *
 * The desktop app runs next to the person, so it can use the operating
 * system's own notification sound. A remote Web UI is a browser tab that may
 * live on another machine: there is no host speaker the human can hear, so the
 * panel synthesises a soft two-tone cue with Web Audio instead.
 *
 * Nothing in this module is allowed to break a hand-over: a missing player, a
 * refused spawn or a hung command all collapse to `false`, which tells the
 * caller to fall back to the web cue.
 *
 * @module dsh-embedded-browser/sound
 */

import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * How long a native sound command may run before it is abandoned.
 *
 * Windows PowerShell is not instant: measured on the acceptance machine,
 * a hidden `-NoProfile` launch takes ~3.4 s before even `Write-Output` and
 * ~4.1 s through SoundPlayer.PlaySync(). The original 3 s budget therefore
 * killed every cue before it could play; 10 s leaves ample headroom without
 * blocking the hand-over (execFile is asynchronous and has its own guard).
 */
export const HOST_SOUND_TIMEOUT_MS = 10_000

const HOST_CUE_FILENAME = 'dsh-embedded-browser-ask-human.wav'

/**
 * Build a deliberately louder, self-contained two-tone cue.
 *
 * Windows' built-in `SystemSounds.Asterisk` is mixed very low on many
 * machines; relying on the user's system volume is not enough for a
 * hand-over that is easy to miss. This synthesises a 16-bit mono WAV at
 * near-full scale (0.85 peak, 880 Hz then 1174.66 Hz, ~410 ms total) with
 * short fades so there is no click.
 *
 * @param options - `sampleRate` override for tests.
 * @returns a complete RIFF/WAVE buffer ready to write and play.
 */
export function buildHostCueWav({ sampleRate = 44_100 } = {}) {
  const tones = [
    { start: 0, duration: 0.16, frequency: 880 },
    { start: 0.17, duration: 0.24, frequency: 1174.66 },
  ]
  const totalSeconds = 0.41
  const frames = Math.floor(sampleRate * totalSeconds)
  const samples = Buffer.alloc(frames * 2)
  for (let index = 0; index < frames; index += 1) {
    const at = index / sampleRate
    let value = 0
    for (const tone of tones) {
      const local = at - tone.start
      if (local < 0 || local >= tone.duration) continue
      const attack = Math.min(1, local / 0.012)
      const release = Math.min(1, (tone.duration - local) / 0.06)
      value += Math.sin(2 * Math.PI * tone.frequency * local) * attack * release * 0.85
    }
    const clamped = Math.max(-1, Math.min(1, value))
    samples.writeInt16LE(Math.round(clamped * 32_767), index * 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + samples.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(samples.length, 40)
  return Buffer.concat([header, samples])
}

/**
 * Make the loud cue available to PowerShell. Never throws: a read-only or
 * missing temp directory simply returns `undefined` and the caller keeps the
 * built-in system sound as its fallback.
 *
 * @returns the WAV path, or `undefined` when it could not be written.
 */
export function ensureHostCueFile() {
  try {
    const file = join(tmpdir(), HOST_CUE_FILENAME)
    writeFileSync(file, buildHostCueWav())
    return file
  } catch {
    return undefined
  }
}

/**
 * Decide who owns the cue for one hand-over request.
 *
 * @param options - `enabled` (the live askHumanSound switch) and `platform`.
 * @returns `'off'` when muted, `'host'` on Windows/macOS, `'web'` elsewhere.
 */
export function humanSoundMode({ enabled = true, platform = process.platform } = {}) {
  if (enabled === false) return 'off'
  return platform === 'win32' || platform === 'darwin' ? 'host' : 'web'
}

/**
 * The native command for a platform, or `undefined` when the host has none.
 *
 * Kept as data so the platform branches are testable without spawning
 * anything. The Windows sound is played through the .NET system-sound API so
 * no audio file has to ship with the plugin; macOS uses the built-in Glass
 * alert. Linux deliberately has no hard dependency on an external player and
 * falls through to the panel's Web Audio cue.
 *
 * @param platform - Node platform string.
 * @param options - `cuePath` (the synthesised loud WAV) for Windows; when it
 *   is absent the built-in Asterisk sound remains the fallback.
 * @returns `{ file, args, options }` or `undefined`.
 */
export function hostSoundCommand(platform = process.platform, { cuePath } = {}) {
  if (platform === 'win32') {
    if (typeof cuePath === 'string' && cuePath !== '') {
      const quoted = cuePath.replace(/'/g, "''")
      return {
        file: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-Command',
          `(New-Object System.Media.SoundPlayer '${quoted}').PlaySync()`,
        ],
        options: { windowsHide: true, timeout: HOST_SOUND_TIMEOUT_MS },
      }
    }
    return {
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        '[System.Media.SystemSounds]::Asterisk.Play()',
      ],
      options: { windowsHide: true, timeout: HOST_SOUND_TIMEOUT_MS },
    }
  }
  if (platform === 'darwin') {
    return {
      file: 'afplay',
      args: ['/System/Library/Sounds/Glass.aiff'],
      options: { timeout: HOST_SOUND_TIMEOUT_MS },
    }
  }
  return undefined
}

/**
 * Fire the host's native notification sound without blocking the hand-over.
 *
 * @param options - `platform`, an injectable `execFileImpl` for tests, and a
 *   `logger` used only for a debug breadcrumb on failure.
 * @returns a promise resolving `true` when the command succeeded, otherwise
 *   `false`. The promise never rejects.
 */
export function playHostSound({ platform = process.platform, execFileImpl = execFile, logger } = {}) {
  return new Promise((resolve) => {
    let settled = false
    let guard
    const finish = (played) => {
      if (settled === true) return
      settled = true
      if (guard !== undefined) clearTimeout(guard)
      resolve(played === true)
    }
    const noteFailure = (error) => {
      try {
        logger?.debug?.(`ask_human host sound unavailable: ${error?.message ?? error}`)
      } catch {
        /* logging must never turn a missing sound into a failed hand-over */
      }
    }
    try {
      const cuePath = platform === 'win32' ? ensureHostCueFile() : undefined
      const command = hostSoundCommand(platform, { cuePath })
      if (command === undefined) {
        finish(false)
        return
      }
      const child = execFileImpl(command.file, command.args, command.options, (error) => {
        if (error !== undefined && error !== null) {
          noteFailure(error)
          finish(false)
          return
        }
        finish(true)
      })
      // The callback owns success/failure, but a broken spawn can also arrive
      // as an 'error' event; settle on the first signal only.
      if (child !== undefined && child !== null && typeof child.on === 'function') {
        child.on('error', (error) => {
          noteFailure(error)
          finish(false)
        })
      }
      // Safety net for an injected/blocked launcher that never calls back.
      guard = setTimeout(() => finish(false), HOST_SOUND_TIMEOUT_MS + 500)
      guard.unref?.()
    } catch (error) {
      noteFailure(error)
      finish(false)
    }
  })
}
