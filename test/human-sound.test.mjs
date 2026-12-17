/**
 * ask_human sound cue: platform selection, non-throwing host playback,
 * the askHumanSound setting, and the Web Audio fallback wiring.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { BASE_PATH, makeRoutes } = await import('../lib/routes.js')
const {
  HOST_SOUND_TIMEOUT_MS,
  buildHostCueWav,
  ensureHostCueFile,
  hostSoundCommand,
  humanSoundMode,
  playHostSound,
} = await import('../lib/sound.js')

const read = (name) => readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
const client = read('client.js')
const indexSource = read('index.js')
const routesSource = read('routes.js')

function makeDeps(overrides = {}) {
  const manager = {
    status: async () => ({ running: true, mode: 'headless', sessions: 0 }),
    listSessions: () => [],
    executable: '/usr/bin/chrome',
    mode: 'headless',
    profileDir: () => '/tmp/profile',
  }
  const human = { snapshot: () => null, snapshotAll: () => [], cancel() {}, done: () => false, has: () => false }
  const hub = {
    connections: new Map(),
    connectionsFor: () => [],
    framesDropped: 0,
    watched: null,
    pollers: new Set(),
    pushState: async () => {},
    sync: async () => {},
    residency: { describe: () => ({ mode: 'on-demand', idleMinutes: 15, maxLive: 3 }) },
  }
  return { connection: { requestRejection: () => undefined }, manager, human, hub, version: '1.2.1', ...overrides }
}

function makeReq({ method = 'GET', url = '', headers = {}, body } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = url
  req.headers = headers
  return req
}
function makeRes() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    res: {
      writeHead(status, headers) {
        out.status = status
        Object.assign(out.headers, headers ?? {})
      },
      end(chunk) {
        out.body = chunk === undefined ? '' : String(chunk)
      },
    },
  }
}
async function hit(routes, path, options = {}) {
  const route = routes.find((entry) => entry.path === path)
  assert.ok(route, `route ${path} must exist`)
  const { res, out } = makeRes()
  await route.handler(makeReq(options), res)
  const isJson = String(out.headers['content-type'] ?? '').startsWith('application/json')
  return { status: out.status, json: isJson && out.body !== '' ? JSON.parse(out.body) : undefined }
}

test('humanSoundMode: muting wins, Windows/macOS use the host, everything else falls back to web', () => {
  for (const platform of ['win32', 'darwin', 'linux', 'freebsd']) {
    assert.equal(humanSoundMode({ enabled: false, platform }), 'off')
  }
  assert.equal(humanSoundMode({ platform: 'win32' }), 'host')
  assert.equal(humanSoundMode({ enabled: true, platform: 'darwin' }), 'host')
  assert.equal(humanSoundMode({ enabled: true, platform: 'linux' }), 'web')
  assert.equal(humanSoundMode({ enabled: true, platform: 'freebsd' }), 'web')
})

test('hostSoundCommand carries the exact native commands and a launch-safe 10 s timeout', () => {
  assert.equal(HOST_SOUND_TIMEOUT_MS, 10_000)
  assert.deepEqual(hostSoundCommand('win32'), {
    file: 'powershell.exe',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-Command',
      '[System.Media.SystemSounds]::Asterisk.Play()',
    ],
    options: { windowsHide: true, timeout: 10_000 },
  })
  assert.deepEqual(hostSoundCommand('darwin'), {
    file: 'afplay',
    args: ['/System/Library/Sounds/Glass.aiff'],
    options: { timeout: 10_000 },
  })
  assert.equal(hostSoundCommand('linux'), undefined, 'Linux never depends on an external player')
})

test('buildHostCueWav is a valid ~0.41 s mono PCM cue at near-full scale so it is clearly audible', () => {
  const wav = buildHostCueWav()
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE')
  assert.equal(wav.subarray(12, 16).toString('ascii'), 'fmt ')
  assert.equal(wav.readUInt16LE(20), 1, 'PCM')
  assert.equal(wav.readUInt16LE(22), 1, 'mono')
  assert.equal(wav.readUInt32LE(24), 44_100)
  assert.equal(wav.readUInt16LE(34), 16, '16-bit samples')
  const dataBytes = wav.readUInt32LE(40)
  assert.equal(wav.length, 44 + dataBytes)
  assert.ok(Math.abs(dataBytes / 2 / 44_100 - 0.41) < 0.01, 'about 410 ms, long enough to notice')
  let peak = 0
  let energy = 0
  const frames = dataBytes / 2
  for (let index = 0; index < frames; index += 1) {
    const sample = wav.readInt16LE(44 + index * 2)
    peak = Math.max(peak, Math.abs(sample))
    energy += sample * sample
  }
  assert.ok(peak >= 0.8 * 32_767, `peak amplitude should be near full scale (got ${peak})`)
  assert.ok(Math.sqrt(energy / frames) > 0.2 * 32_767, 'the cue has real energy, not silence or a click')
})

test('ensureHostCueFile writes the loud cue to a readable WAV; hostSoundCommand uses SoundPlayer for it and keeps Asterisk as fallback', () => {
  const file = ensureHostCueFile()
  assert.ok(typeof file === 'string' && file.endsWith('dsh-embedded-browser-ask-human.wav'))
  assert.equal(existsSync(file), true)
  assert.equal(readFileSync(file).subarray(0, 4).toString('ascii'), 'RIFF')
  const loud = hostSoundCommand('win32', { cuePath: file })
  assert.equal(loud.file, 'powershell.exe')
  assert.ok(loud.args.at(-1).includes('System.Media.SoundPlayer'))
  assert.ok(loud.args.at(-1).includes(file.replace(/'/g, "''")))
  assert.ok(loud.args.at(-1).includes('.PlaySync()'))
  assert.deepEqual(loud.options, { windowsHide: true, timeout: 10_000 })
  const escaped = hostSoundCommand('win32', { cuePath: "C:\\a'b\\cue.wav" })
  assert.ok(escaped.args.at(-1).includes("'C:\\a''b\\cue.wav'"))
  assert.deepEqual(hostSoundCommand('win32').args.at(-1), '[System.Media.SystemSounds]::Asterisk.Play()')
})

test('playHostSound on Windows is asynchronous, forwards the loud SoundPlayer command and resolves per the callback', async () => {
  const calls = []
  let finish
  const execFileImpl = (...args) => {
    calls.push(args)
    finish = args[3]
    return { on() {} }
  }
  const playing = playHostSound({ platform: 'win32', execFileImpl })
  assert.equal(calls.length, 1, 'the command is launched before the promise settles')
  const [file, args, options, callback] = calls[0]
  assert.equal(file, 'powershell.exe')
  assert.deepEqual(args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command'])
  assert.match(args[5], /^\(New-Object System\.Media\.SoundPlayer '.*dsh-embedded-browser-ask-human\.wav'\)\.PlaySync\(\)$/)
  assert.equal(existsSync(args[5].match(/'([^']+)'/)[1]), true, 'the generated WAV exists before the player starts')
  assert.deepEqual(options, { windowsHide: true, timeout: 10_000 })
  assert.equal(typeof callback, 'function')
  finish(null)
  assert.equal(await playing, true)
})

test('playHostSound on macOS uses afplay and unsupported platforms never spawn anything', async () => {
  const calls = []
  const execFileImpl = (file, args, options, callback) => {
    calls.push([file, args, options])
    callback(null)
    return { on() {} }
  }
  assert.equal(await playHostSound({ platform: 'darwin', execFileImpl }), true)
  assert.deepEqual(calls, [['afplay', ['/System/Library/Sounds/Glass.aiff'], { timeout: 10_000 }]])
  let spawned = 0
  assert.equal(
    await playHostSound({
      platform: 'linux',
      execFileImpl: () => {
        spawned += 1
      },
    }),
    false,
  )
  assert.equal(spawned, 0)
})

test('playHostSound never throws or rejects: spawn error, callback error, throwing logger and sync throw all resolve false', async () => {
  const throwingLogger = {
    debug() {
      throw new Error('logger exploded')
    },
  }
  const callbackError = playHostSound({
    platform: 'win32',
    logger: throwingLogger,
    execFileImpl: (_file, _args, _options, callback) => {
      callback(new Error('powershell missing'))
      return { on() {} }
    },
  })
  assert.equal(await callbackError, false)

  let errorListener
  const eventError = playHostSound({
    platform: 'darwin',
    logger: throwingLogger,
    execFileImpl: () => ({
      on(name, handler) {
        if (name === 'error') errorListener = handler
      },
    }),
  })
  errorListener(new Error('ENOENT afplay'))
  assert.equal(await eventError, false)

  const syncThrow = playHostSound({
    platform: 'win32',
    logger: throwingLogger,
    execFileImpl: () => {
      throw new Error('spawn EPERM')
    },
  })
  assert.equal(await syncThrow, false)
})

test('POST /settings accepts askHumanSound booleans and rejects non-booleans before applySettings', async () => {
  const patches = []
  const routes = makeRoutes(
    makeDeps({
      applySettings: (patch) => {
        patches.push(patch)
        return { ok: true, ...patch }
      },
    }),
  )
  for (const value of [true, false]) {
    const ok = await hit(routes, `${BASE_PATH}/settings`, { method: 'POST', body: { askHumanSound: value } })
    assert.equal(ok.status, 200)
    assert.deepEqual(patches.at(-1), { askHumanSound: value })
  }
  for (const value of ['yes', 0, 1, null, {}]) {
    const bad = await hit(routes, `${BASE_PATH}/settings`, { method: 'POST', body: { askHumanSound: value } })
    assert.equal(bad.status, 400, `${JSON.stringify(value)} must be rejected`)
    assert.match(bad.json.error, /askHumanSound must be a boolean/)
  }
  assert.equal(patches.length, 2, 'invalid values never reach applySettings')
  assert.match(routesSource, /body\.askHumanSound !== undefined[\s\S]{0,220}patch\.askHumanSound = body\.askHumanSound/)
})

test('the host persists askHumanSound, exposes it in the runtime summary and applies it live', () => {
  assert.match(indexSource, /import \{ humanSoundMode, playHostSound \} from '\.\/sound\.js'/)
  assert.match(indexSource, /askHumanSound: z\.boolean\(\)\.default\(true\)/)
  assert.match(indexSource, /if \(typeof overrides\.askHumanSound === 'boolean'\) settings\.askHumanSound = overrides\.askHumanSound/)
  assert.match(indexSource, /if \(typeof patch\.askHumanSound === 'boolean'\) \{[\s\S]{0,120}next\.askHumanSound = patch\.askHumanSound/)
  assert.match(indexSource, /if \(typeof next\.askHumanSound === 'boolean'\) settings\.askHumanSound = next\.askHumanSound/)
  assert.match(indexSource, /askHumanSound: settings\.askHumanSound !== false/)
})

test('human-request broadcast carries soundMode: host/web/off, and a failed host player pushes a one-shot web fallback', () => {
  assert.match(
    indexSource,
    /const soundMode = humanSoundMode\(\{ enabled: settings\.askHumanSound !== false, platform: process\.platform \}\)/,
  )
  assert.match(
    indexSource,
    /hub\.broadcast\(\{ type: 'human-request', sessionId: event\.sessionId, request: event\.request, soundMode \}, event\.sessionId\)/,
  )
  assert.match(indexSource, /if \(soundMode === 'host'\) \{[\s\S]{0,180}void playHostSound\(\{ logger \}\)/)
  assert.match(
    indexSource,
    /if \(human\.snapshot\(event\.sessionId\)\?\.id !== event\.request\.id\) return/,
    'a late failure never rings after the request was answered or replaced',
  )
  assert.match(
    indexSource,
    /type: 'human-sound', sessionId: event\.sessionId, id: event\.request\.id, soundMode: 'web'/,
  )
  assert.match(indexSource, /settings\.askHumanSound !== false/)
})

test('settings panel has the Hand-over sound switch in both languages and defaults to ticked', () => {
  assert.ok(client.includes("askHumanSound: '人工接管提示音'"))
  assert.ok(client.includes("askHumanSound: 'Hand-over sound'"))
  assert.ok(client.includes("askHumanSoundNote: 'AI 请求人工接管时响一次提示音；桌面端使用系统提示音，远程 Web 用浏览器合成音。'"))
  assert.ok(client.includes('askHumanSoundNote: \'Play a short cue once when the AI asks for a human; the desktop app uses its system sound and a remote Web UI synthesises it in the browser.\''))
  assert.ok(
    client.includes(
      "check(dict.askHumanSound, current.askHumanSound !== false, (next) => void changeSettings({ askHumanSound: next }), dict.askHumanSoundNote)",
    ),
    'the switch reads askHumanSound (default true) and posts a boolean change',
  )
})

test('client Web Audio fallback synthesises a ~250ms two-tone cue, is deduped by request id and never rings for host/off', () => {
  assert.ok(client.includes('function playWebAudioCue()'))
  assert.ok(client.includes('window.AudioContext || window.webkitAudioContext'))
  assert.ok(client.includes('ctx.createOscillator()'), 'uses OscillatorNode synthesis, not an audio asset')
  assert.ok(client.includes('oscillator.type = \'sine\''))
  assert.ok(client.includes('exponentialRampToValueAtTime(peak, start + 0.02)'), 'fade in')
  assert.ok(client.includes('exponentialRampToValueAtTime(0.0001, start + duration)'), 'fade out')
  assert.ok(client.includes('tone(660, now, 0.12, 0.12)'))
  assert.ok(client.includes('tone(880, now + 0.11, 0.15, 0.09)'))
  assert.match(
    client,
    /const ringHumanSound = \(id, mode\) => \{[\s\S]{0,260}if \(mode !== 'web'[\s\S]{0,160}if \(soundedHumanRef\.current\.has\(id\)\) return[\s\S]{0,120}soundedHumanRef\.current\.add\(id\)[\s\S]{0,80}playWebAudioCue\(\)/,
  )
  assert.match(client, /ringHumanSound\(request\?\.id, message\.soundMode\)/)
  assert.match(
    client,
    /if \(message\.type === 'human-sound'\) \{[\s\S]{0,300}message\.soundMode === 'web' && humanIdRef\.current === message\.id[\s\S]{0,80}ringHumanSound\(message\.id, 'web'\)/,
  )
})
