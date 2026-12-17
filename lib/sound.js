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

/** How long a native sound command may run before it is abandoned. */
export const HOST_SOUND_TIMEOUT_MS = 3_000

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
 * @returns `{ file, args, options }` or `undefined`.
 */
export function hostSoundCommand(platform = process.platform) {
  if (platform === 'win32') {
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
      const command = hostSoundCommand(platform)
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
