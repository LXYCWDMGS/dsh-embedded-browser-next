/**
 * The panel's live channel: one stream per *watched* session, input back to the
 * session the panel belongs to.
 *
 * Chrome only emits `Page.startScreencast` frames for the **active** tab
 * (`references/PITFALLS.md` #13), and a DSH host runs one Chrome for every
 * session. So this hub is the single owner of "which tab is in front": the
 * session whose panel is actually being looked at gets a real screencast, every
 * other attached session is served by polled `Page.captureScreenshot` frames,
 * and input is replayed into the panel's own session rather than into "the"
 * page. Activation is deliberately confined here — the AI never moves the
 * foreground, because every tab accepts injected input either way.
 *
 * @module dsh-embedded-browser/screencast
 */

import { sleep } from './browser.js'
import { createLogWriter, logFile } from './diagnostics.js'
import { saveDownload } from './downloads.js'
import { MjpegSink } from './mjpeg.js'
import { Residency } from './residency.js'

/**
 * One line per reporting window on the whole picture path: frames produced,
 * bytes pushed, frames dropped by back-pressure, the current frame ceiling, and
 * what the panel measured for itself.
 *
 * "The frame rate is low" has four candidate causes — Chrome composites slowly,
 * the socket cannot drain, the decoder is slow, or the panel paints slowly — and
 * they cannot be told apart from a number in the status bar. This file is how
 * they are told apart.
 */
const STREAM_LOG = logFile('browser-stream.log', 'DSH_BROWSER_STREAM_LOG')

/**
 * Buffered: this sits on the frame-stream path, where a `statSync` + `appendFileSync`
 * pair per line was jitter in the very frame rate it was measuring. The writer owns
 * the 1 MB ceiling and rotates by truncation.
 */
const streamTrace = createLogWriter(STREAM_LOG)

/** Queue one diagnostic line; a failing trace must never disturb the stream. */
function streamLog(line) {
  streamTrace.write(`${new Date().toISOString()} ${line}\n`)
}

/**
 * Drop frames (rather than queue them) once a socket is this far behind.
 *
 * The ceiling is **per session and derived from the frames actually flowing**,
 * not a constant. At ~200 KB a frame, 3 MB meant fifteen frames of slack — half a
 * second of lag that the panel faithfully played out. A megabyte keeps the
 * backlog around a fifth of a second, which is a delay nobody notices but a stall
 * everybody does.
 *
 * The constants below are the guard rails of that derivation: never less than
 * three frames' worth (a single big frame must not trip the gate), never more
 * than a megabyte.
 */
const MIN_BUFFERED_BYTES = 128 * 1024
const MAX_BUFFERED_BYTES = 1024 * 1024
/** Frames of backlog tolerated before frames are dropped instead of queued. */
const BUFFERED_FRAMES = 3

/** How often the panels are told about URL/title/session changes. */
const STATE_POLL_MS = 2500

/**
 * First gate of the stall watchdog, and its hard ceiling.
 *
 * A screencast is **change-driven**: a page that is sitting still emits no frames
 * at all. "No frame for a while" therefore says nothing about the pipeline — only
 * "an input got no frame in reply" does. The gate doubles on each fruitless
 * restart and resets the moment a frame arrives, so a genuinely dead pipe heals
 * within seconds while a healthy-but-quiet page is never touched.
 */
const STALL_BASE_MS = 8000
const STALL_MAX_MS = 300_000

/** Polled frame cadence for sessions that are not in front (~7 fps at 140 ms). */
const DEFAULT_POLL_MS = 140

/**
 * Frame-rate gates used when the viewer is behind.
 *
 * The bottleneck on a moving picture is not the capture, it is the viewer's own
 * decoder: a 1151×799 JPEG measured ~204 KB on a playing video, and Chrome emits
 * up to ~54 fps, so the pipeline was pushing **8 MB/s** into an `<img>` that could
 * not keep up. Measured result: `writableLength` climbing to 860 KB (four frames
 * of backlog) and 200+ dropped frames — the picture stayed visible but stuttered,
 * which reads as "特别特别的卡".
 *
 * Dropping frames after they are queued does not fix that; the queue is already
 * the lag. Gating *before* sending does: 25 ms is 40 fps, 50 ms is 20 fps, and on
 * a video 20–40 fps is visually complete. The gate only engages while bytes are
 * actually backed up, so ordinary scrolling keeps full rate.
 */
const FRAME_GATE_LIGHT_MS = 25
const FRAME_GATE_HEAVY_MS = 50

/** Backlog, in frames, at which the gate stops being polite. */
const FRAME_GATE_HEAVY_FRAMES = 1.5

/**
 * How long after the last input the stream returns to the sharp profile.
 *
 * Moving and reading want opposite things. While the picture moves, a smaller,
 * coarser frame arrives and decodes sooner — that is what "跟手" is made of. Once
 * the hand stops, the same picture is going to be read, so sharpness wins again.
 * 320 ms is longer than the gap inside one wheel gesture (one notch every ~30 ms)
 * and shorter than a person's pause before reading, so a gesture never flips the
 * profile back and forth in the middle.
 */
const PROFILE_IDLE_MS = 320

/** Shortest interval between two profile swaps, so a flick never thrashes CDP. */
const PROFILE_MIN_GAP_MS = 120

/**
 * Gap under which two inputs count as one continuous gesture.
 *
 * A wheel gesture repeats every ~16–30 ms and a drag every frame, so this is
 * comfortably above both and far below the pause between two separate gestures.
 *
 * The distinction matters because a swap is not free: `stop` + `start` measured
 * 3–61 ms, which is the same order as the transfer it saves. For one isolated
 * click the trade is a loss — measured p50 was 18–24 ms sharp against 20–28 ms
 * adaptive. For a sustained scroll it is a large win, because the cost is paid
 * once and every following frame is four times smaller.
 */
const BURST_GAP_MS = 120

/**
 * How long a profile swap may occupy the CDP wire.
 *
 * The wire is shared with every input command, and the CDP default is 30 s: one
 * swap that never answers sits in front of the next wheel event for half a
 * minute, which is exactly how a test run went from 40 s to six minutes. A swap
 * only improves a picture that is already arriving, so it gets a budget far below
 * that and gives up instead of holding the input path hostage.
 */
const SWAP_TIMEOUT_MS = 1500


/** CDP modifier bitmask values. */
const MODIFIERS = { alt: 1, ctrl: 2, meta: 4, shift: 8 }

/** Translate the panel's modifier list into the CDP bitmask. */
function modifierMask(list) {
  if (!Array.isArray(list)) return 0
  let mask = 0
  for (const name of list) mask |= MODIFIERS[name] ?? 0
  return mask
}

/**
 * Bridges every session's page to the panels that render it.
 */
export class ScreencastHub {
  /**
   * @param options - browser manager, logger, metrics config, human broker.
   */
  constructor({ manager, logger, viewport, renderScale, fitPanelAspect, transport, quality, maxWidth, maxHeight, human, pollMs = DEFAULT_POLL_MS, adaptive = true, fastScale = 0.55, fastQuality = 50, residency }) {
    this.manager = manager
    this.logger = logger
    /**
     * Which conversation keeps its real browser, and when one is closed.
     *
     * The hub owns the guest table, so it is the only place that knows which
     * sessions currently have a real browser — the sweeper asks it. The policy
     * itself lives in `Residency` so "may this go?" is testable without Electron.
     */
    this.residency = residency ?? new Residency({ logger })
    /** sessionId -> timer waiting for a panel to confirm its guest is gone. */
    this.reclaimWatch = new Map()
    /**
     * sessionId -> `{ at, reason }` for panels that went away and did **not** come
     * back.
     *
     * The agent has to be told that the browser it was driving is gone, because the
     * alternative — silently answering from the headless tab — looks identical to
     * success while describing a different machine (no logins, freshly loaded
     * page). It is *not* an error: the human may have walked away on purpose, and
     * deciding whether to stop, retry, or tell them is the agent's call, not ours.
     */
    this.lostPanel = new Map()
    /** Sessions the sweeper has asked to let go, so the reason is not lost. */
    this.reclaiming = new Set()
    this.viewport = viewport
    // Frames arrive at `viewport × renderScale`; the panel must divide bitmap
    // coordinates by this to get back to CDP's CSS-pixel input space.
    this.renderScale = Number.isFinite(Number(renderScale)) ? Math.min(2, Math.max(1, Number(renderScale))) : 1
    /** Whether a panel may reshape the viewport to its own aspect ratio. */
    this.fitPanelAspect = fitPanelAspect !== false
    /** `mjpeg` streams into an <img>; `ws` feeds the canvas fallback. */
    this.transport = transport === 'ws' ? 'ws' : 'mjpeg'
    this.quality = quality
    this.maxWidth = maxWidth
    this.maxHeight = maxHeight
    this.human = human
    this.pollMs = Math.max(60, pollMs)
    /**
     * Whether the picture trades sharpness for hand-following while it moves.
     *
     * `off` pins every frame to the configured quality and size, which is exactly
     * the behaviour of the previous release.
     */
    this.adaptive = adaptive !== false
    /** Edge multiplier of the fast profile, relative to the sharp ceiling. */
    const scale = Number(fastScale)
    this.fastScale = Number.isFinite(scale) ? Math.min(1, Math.max(0.25, scale)) : 0.55
    /** JPEG quality of the fast profile. */
    const fast = Number(fastQuality)
    this.fastQuality = Number.isFinite(fast) ? Math.min(95, Math.max(20, Math.round(fast))) : 50
    /** `sharp` while the page is being read, `fast` while it is being moved. */
    this.profile = 'sharp'
    /** Timestamp of the last swap, backing the anti-thrash gap. */
    this.profileAt = 0
    /** Timer that walks the profile back to `sharp` once the hand stops. */
    this.profileTimer = undefined
    /** Timestamp of the newest input that expects a repaint. */
    this.lastMoveAt = 0
    /**
     * Exponential moving average of one encoded frame, in bytes.
     *
     * Drives the back-pressure gate: a ceiling that is a fixed number of bytes is
     * a different number of *frames* on every page, and the number of frames of
     * backlog is the only thing that turns into visible lag.
     */
    this.avgFrameBytes = 0
    /** Panel connections; each carries `sessionId`, `watching` and `focusedAt`. */
    this.connections = new Set()
    /** sessionId whose tab is held in front and streamed with the real screencast. */
    this.watched = undefined
    this.stream = undefined
    this.streamTask = Promise.resolve()
    /** sessionId -> { timer, busy, lastFrameAt } */
    this.pollers = new Map()
    /** sessionId -> { count, since } backing the `fps` number the panel shows. */
    this.frameStats = new Map()
    this.stateTimer = undefined
    this.lastStates = new Map()
    this.lastOverview = undefined
    this.framesDropped = 0
    /** Frames the rate gate held back because the viewer was still busy. */
    this.framesGated = 0
    this.pollFrames = 0
    this.focusSeq = 0
    /**
     * Following a native panel's navigation in the host browser.
     *
     * `followTarget` is the newest URL to load; `following` says a loop is already
     * draining it. Only the newest one is kept, because the human can click three
     * links faster than one page loads and walking through every intermediate page
     * would load three pages nobody asked for.
     */
    this.followTarget = ''
    this.following = false
    /**
     * Native panels that can act as the browser.
     *
     * A panel showing a real Chromium guest owns the page the human is looking at,
     * and that browser is the one sites do not treat as a bot. When one is mounted
     * for a session, tool calls are forwarded to it instead of driving the second,
     * invisible, headless browser.
     */
    this.guestGlue = new Map()
    this.guestPending = new Map()
    this.guestSeq = 0
    /**
     * Sessions whose page lives in a real browser window instead of the panel.
     *
     * The panel mounts a guest for every session with `open: true`, and a mounted
     * guest wins routing — so after a switch to the window the panel kept taking
     * the tool calls back (measured 2026-11-29: navigate answered `via: panel`
     * right after the window opened). This set travels in every state push, and
     * the panel skips its guest while it is true.
     */
    this.windowed = new Set()
    /**
     * sessionId -> `{ lastFrameAt, lastInputAt, gate }` — the watchdog's memory.
     *
     * It deliberately lives on the hub rather than on `this.stream`, because
     * `startStream()` builds a **new** stream object for every (re)start. Keeping
     * the state there meant a restart reset the backoff to 8 s and refreshed
     * `lastInputAt` to "just now", so a still page looked like a freshly-touched
     * one that had stalled: the watchdog restarted the stream every ten seconds,
     * forever, with its own log line promising "next check in 16s".
     */
    this.health = new Map()
  }

  /** The watchdog state for one session, created on first use. */
  healthOf(sessionId) {
    let state = this.health.get(sessionId)
    if (state === undefined) {
      // `lastInputAt: 0` means "nobody has touched this yet" on purpose. Seeding it
      // with `Date.now()` made a freshly opened panel look like a page that had
      // just been interacted with, so a still page was judged stale exactly once,
      // eight seconds after opening. A stream that never produces a first frame
      // still heals: any real input arms the watchdog.
      state = { lastFrameAt: Date.now(), lastInputAt: 0, gate: STALL_BASE_MS }
      this.health.set(sessionId, state)
    }
    return state
  }

  /** Count one frame handed to a session's panels. */
  countFrame(sessionId, bytes = 0) {
    // Guard the accumulator: `NaN += 0` is still NaN, so one non-numeric size
    // would poison this session's byte counter for the rest of the process and
    // every later `kb=` line would read NaN.
    const size = Number.isFinite(Number(bytes)) ? Number(bytes) : 0
    let stat = this.frameStats.get(sessionId)
    if (stat === undefined) {
      stat = { count: 0, bytes: 0, since: Date.now() }
      this.frameStats.set(sessionId, stat)
    }
    stat.count += 1
    stat.bytes = Number.isFinite(stat.bytes) ? stat.bytes + size : size
  }

  /**
   * Close one measurement window and reset it.
   *
   * @param sessionId - session whose panels are being measured.
   * @returns `{ fps, frames, bytes, span }`, or undefined while the window is
   * too short to mean anything (a freshly attached panel, or a still page).
   */
  takeWindow(sessionId) {
    const stat = this.frameStats.get(sessionId)
    if (stat === undefined) return undefined
    const span = Date.now() - stat.since
    if (span < 400) return undefined
    const frames = stat.count
    // Self-heal a value that was already poisoned before the guard existed.
    const bytes = Number.isFinite(stat.bytes) ? stat.bytes : 0
    stat.count = 0
    stat.bytes = 0
    stat.since = Date.now()
    return { fps: Math.round((frames * 1000) / span), frames, bytes, span }
  }

  /** Every panel attached to one session. */
  connectionsFor(sessionId) {
    const list = []
    for (const connection of this.connections) {
      if (connection.sessionId === sessionId) list.push(connection)
    }
    return list
  }

  /**
   * Whether this session already has an `<img>` viewer taking the frames.
   *
   * When it does, the session's WebSocket panel is control-and-input only: sending
   * it the same frames as well would double the bandwidth for pictures nobody
   * paints.
   *
   * @param sessionId - session to test.
   * @returns True when at least one MJPEG sink is attached.
   */
  hasMjpegViewer(sessionId) {
    for (const connection of this.connections) {
      if (connection.sessionId === sessionId && connection instanceof MjpegSink) return true
    }
    return false
  }

  /** Send one control message to every panel, or to one session's panels. */
  broadcast(message, sessionId) {
    for (const connection of this.connections) {
      if (sessionId !== undefined && connection.sessionId !== sessionId) continue
      connection.sendJson(message)
    }
  }

  /** Accept a panel connection for one session. */
  async attach(connection, sessionId) {
    connection.sessionId = sessionId
    connection.watching = false
    connection.focusedAt = 0
    this.connections.add(connection)
    connection.on('close', () => {
      this.connections.delete(connection)
      // A panel that goes away takes its guest with it: any tool call waiting on it
      // must fail now rather than sit until its timeout.
      this.dropGuest(connection)
      void this.sync()
    })
    connection.on('message', (message) => {
      if (message.type !== 'text') return
      let payload
      try {
        payload = JSON.parse(message.data)
      } catch {
        return
      }
      void this.handleMessage(connection, payload).catch((error) => {
        this.logger?.debug?.(`panel message failed: ${error.message}`)
      })
    })
    await this.welcome(connection, sessionId)
  }

  /**
   * Accept a receive-only HTTP viewer for one session.
   *
   * The response is a `multipart/x-mixed-replace` stream that a plain `<img>`
   * renders, so the panel never decodes a frame in JavaScript. Input and control
   * still travel over that session's WebSocket: a replacement response has no
   * upstream, and keeping one control channel avoids two sources of truth for
   * focus.
   *
   * @param sessionId - the session whose tab this viewer watches.
   * @param response - the HTTP response to hold open.
   * @returns the sink, so the caller can inspect or close it.
   */
  async attachMjpeg(sessionId, response) {
    const sink = new MjpegSink({ response, logger: this.logger })
    sink.sessionId = sessionId
    // An `<img>` viewer *is* somebody watching, even though it sends no input.
    // Marking it idle would tie the whole stream's survival to the WebSocket
    // control channel: one transient socket blip would make `sync()` decide the
    // session is unwatched, stop the screencast, and freeze a picture that is
    // still on screen. Input still arrives over the socket; looking does not.
    sink.watching = true
    sink.focusedAt = Date.now()
    this.connections.add(sink)
    sink.on('close', () => {
      this.connections.delete(sink)
      void this.sync()
    })
    // A browser that navigates away or a panel that unmounts closes the socket
    // without telling us; the response is the authority.
    response.on('close', () => sink.close())
    await this.welcome(sink, sessionId)
    return sink
  }

  /**
   * Wake the session's tab, greet the viewer and give it one frame to paint.
   *
   * Shared by both transports so a WebSocket panel and an `<img>` viewer take the
   * exact same path — the frames are identical, only their destination differs.
   *
   * @param connection - a WebSocket connection or an MJPEG sink.
   * @param sessionId - the session to attach it to.
   */
  async welcome(connection, sessionId) {
    let [status, browser] = await Promise.all([
      this.manager.status(sessionId),
      this.manager.status(),
    ])
    // [dsh-rc5 fix] A panel that just became visible is the strongest signal that
    // this session wants a browser: the idle reaper (default 10 min) may have
    // taken the process down, and a host restart drops every tab. Without this the
    // panel attaches to a dead session and stays black, which is the
    // "无法连接 / 连不上" report. It costs one status read when the browser is up.
    if (browser.running !== true || status.session?.open !== true) {
      try {
        await this.manager.ensureSession(sessionId)
        ;[status, browser] = await Promise.all([
          this.manager.status(sessionId),
          this.manager.status(),
        ])
      } catch (error) {
        this.logger?.warn?.(`panel wake failed: ${error.message}`)
      }
    }
    connection.sendJson({
      type: 'hello',
      sessionId,
      // The *live* viewport, not the configured one: the panel maps pointer
      // coordinates through it, and a shaped session is 1440×1726, not 1440×900.
      viewport: status.session?.viewport ?? this.viewport,
      renderScale: this.renderScale,
      quality: this.quality,
      transport: this.transport,
      // The panel draws its own quality hint from these: `adaptive` off means the
      // number never changes, so there is nothing to show.
      adaptive: this.adaptive,
      profile: this.profile,
      mode: status.session?.open === true ? 'poll' : 'idle',
      // The panel mounts a guest as soon as it sees `open`, and `windowed` is what
      // stops it from mounting a second copy of a page that lives in a real
      // window. Carrying it in `hello` closes the gap where the first state push
      // arrives a beat late and a 300ms mount timer wins the race.
      windowed: this.windowed.has(sessionId),
      status,
      browser,
      human: this.human.snapshot(sessionId),
    })
    // A native guest paints itself: capturing a JPEG from the hidden host tab just
    // to fill a canvas nobody reads wastes a CDP round-trip on every reconnect.
    if (connection.native !== true) await this.seedFrame(connection)
    await this.sync()
    await this.pushState({ force: true })
  }

  /**
   * Recompute the foreground session and the poller set.
   *
   * Serialized through `streamTask`: a panel that disconnects stops its stream
   * asynchronously, and starting the next one before that finished used to kill
   * the new screencast (the reconnect race this plugin was born with).
   */
  async sync() {
    let want
    let best = -1
    for (const connection of this.connections) {
      // A native guest paints itself, and a windowed session lives in a real OS
      // browser window — neither displays a screencast pixel stream.
      if (connection.native === true) continue
      if (this.windowed.has(connection.sessionId)) continue
      if (connection.watching === true && connection.focusedAt > best) {
        best = connection.focusedAt
        want = connection.sessionId
      }
    }
    if (want !== this.watched) {
      this.watched = want
      this.manager.setWatched(want)
      this.streamTask = this.streamTask
        .then(async () => {
          await this.stopStream()
          if (want !== undefined) await this.startStream(want)
        })
        .catch((error) => this.logger?.warn?.(`screencast switch failed: ${error.message}`))
      await this.streamTask
    } else if (want !== undefined) {
      // A freshly created session tab steals the foreground; put it back.
      await this.manager.activateSession(want)
      // Activation clears the emulated viewport, so a tab that merely got pushed
      // to the front would silently lose the panel's shape.
      await this.manager.restoreViewport(want)
    }

    const needed = new Set()
    for (const connection of this.connections) {
      // A native guest paints itself, and a windowed session lives in a real OS
      // window. Encoding frames for either spends CPU for a picture nothing displays.
      if (connection.native === true) continue
      if (this.windowed.has(connection.sessionId)) continue
      if (connection.sessionId !== this.watched) needed.add(connection.sessionId)
    }
    for (const sessionId of [...this.pollers.keys()]) {
      if (!needed.has(sessionId)) this.stopPoller(sessionId)
    }
    for (const sessionId of needed) {
      if (!this.pollers.has(sessionId)) this.startPoller(sessionId)
    }
    this.ensureStateTimer()
  }

  /**
   * The `Page.startScreencast` arguments for one profile.
   *
   * CDP fixes these for the life of a screencast — re-issuing `startScreencast`
   * while one is running answers `Screencast is already active`, so changing them
   * means `stop` + `start` (measured at 3–61 ms, i.e. at most one frame).
   *
   * @param name - `sharp` or `fast`; defaults to the profile in force.
   * @returns the CDP parameters, with the ceiling resolved from the current
   * viewport so a shaped panel keeps its shape in both profiles.
   */
  streamParams(name = this.profile) {
    if (name === 'fast') {
      return {
        format: 'jpeg',
        quality: this.fastQuality,
        // Only the *frame ceiling* shrinks, never the page's viewport: resizing
        // the emulated viewport would reflow the page (hundreds of milliseconds
        // and a layout jump) every time a wheel gesture started.
        maxWidth: Math.max(320, Math.round(this.maxWidth * this.fastScale)),
        maxHeight: Math.max(240, Math.round(this.maxHeight * this.fastScale)),
        everyNthFrame: 1,
      }
    }
    return {
      format: 'jpeg',
      quality: this.quality,
      maxWidth: this.maxWidth,
      maxHeight: this.maxHeight,
      everyNthFrame: 1,
    }
  }

  /**
   * How many bytes of unflushed frame data a sink may hold before frames are
   * dropped instead of queued.
   *
   * Dropping is the point: a dropped frame costs nothing but a skipped picture,
   * while a queued one is *latency the viewer pays on every later frame*. The
   * gate is expressed in frames, because "three frames behind" is the quantity a
   * person perceives, and one frame is 8 KB on a mostly-text page and 350 KB on a
   * video page.
   *
   * @param frameBytes - size of the frame about to be sent.
   * @returns the byte ceiling for this send.
   */
  bufferedLimit(frameBytes) {
    const average = this.avgFrameBytes > 0 ? this.avgFrameBytes : Number(frameBytes) || 0
    const wanted = Math.max(average, Number(frameBytes) || 0) * BUFFERED_FRAMES
    if (!Number.isFinite(wanted) || wanted <= 0) return MAX_BUFFERED_BYTES
    return Math.min(MAX_BUFFERED_BYTES, Math.max(MIN_BUFFERED_BYTES, Math.round(wanted)))
  }

  /** Fold one frame size into the moving average that sizes the backlog gate. */
  observeFrameBytes(bytes) {
    const size = Number(bytes)
    if (!Number.isFinite(size) || size <= 0) return
    this.avgFrameBytes = this.avgFrameBytes === 0 ? size : this.avgFrameBytes * 0.8 + size * 0.2
  }

  /**
   * How long to wait before sending another frame, given the current backlog.
   *
   * A backlog of zero means the viewer is keeping up and the picture may run at
   * full speed. Anything above zero means the next frame would be queued behind
   * work the viewer has not done yet, and queueing is exactly what turns into the
   * lag people feel — so the gate slows the source down instead.
   *
   * @param backlog - bytes the viewers have not consumed yet.
   * @returns the minimum interval between frames, in ms (0 = no limit).
   */
  frameInterval(backlog) {
    if (!(backlog > 0)) return 0
    const average = this.avgFrameBytes
    if (average > 0 && backlog >= average * FRAME_GATE_HEAVY_FRAMES) return FRAME_GATE_HEAVY_MS
    return FRAME_GATE_LIGHT_MS
  }

  /**
   * Note that somebody is moving the picture right now.
   *
   * Called for every input that is expected to repaint (the same set the stall
   * watchdog arms on — a bare mouse move must not count, or simply hovering would
   * pin the stream to the coarse profile).
   *
   * Only a **continuous** gesture switches to `fast`. The first input of a burst
   * merely records the time; the second one, arriving within `BURST_GAP_MS`, is
   * what proves the page is being scrubbed rather than clicked once. Switching on
   * every isolated click would pay the 3–61 ms swap for a picture that was going
   * to settle immediately anyway.
   */
  noteActivity() {
    if (this.adaptive !== true || this.stream === undefined) return
    const now = Date.now()
    const previous = this.lastMoveAt
    this.lastMoveAt = now
    if (previous > 0 && now - previous < BURST_GAP_MS && this.profile !== 'fast') {
      void this.swapProfile('fast')
    }
    this.armIdle()
  }

  /** (Re)start the countdown that returns the picture to full sharpness. */
  armIdle() {
    if (this.adaptive !== true) return
    clearTimeout(this.profileTimer)
    this.profileTimer = setTimeout(() => {
      this.profileTimer = undefined
      void this.swapProfile('sharp')
    }, PROFILE_IDLE_MS)
    this.profileTimer.unref?.()
  }

  /**
   * Swap the frame profile, restarting the screencast if one is running.
   *
   * Serialized through `streamTask` for the same reason `sync()` is: a swap and a
   * session switch interleaving would stop the pipe twice and start it twice, and
   * the second `startScreencast` on an already-running stream is an error.
   */
  async swapProfile(name) {
    if (this.adaptive !== true) return
    if (this.profile === name) return
    const now = Date.now()
    if (now - this.profileAt < PROFILE_MIN_GAP_MS) {
      // Too soon after the last swap: fold this one into the pending idle walk
      // rather than thrashing CDP.
      if (name === 'fast') return
      clearTimeout(this.profileTimer)
      this.profileTimer = setTimeout(() => {
        this.profileTimer = undefined
        void this.swapProfile('sharp')
      }, PROFILE_MIN_GAP_MS)
      this.profileTimer.unref?.()
      return
    }
    const previous = this.profile
    this.profile = name
    this.profileAt = now
    const stream = this.stream
    if (stream === undefined) return
    const params = this.streamParams()
    let applied = false
    this.streamTask = this.streamTask
      .then(async () => {
        // A session switch or a panel leaving may have replaced or stopped the
        // stream while this swap waited in the queue; only act on the live one.
        if (this.stream !== stream) return
        try {
          await stream.page.send('Page.stopScreencast', undefined, undefined, SWAP_TIMEOUT_MS)
          await stream.page.send('Page.startScreencast', params, undefined, SWAP_TIMEOUT_MS)
          applied = true
        } catch (error) {
          // A swap is an improvement, never a requirement: if the wire swallowed
          // it, roll the belief back so the hub does not advertise a profile the
          // page is not streaming, and give up quietly.
          this.profile = previous
          this.logger?.warn?.(`profile swap to ${name} failed: ${error.message}`)
          // The stop half may still have landed, which leaves the pipe dead.
          // `restartStream()` waits on the queue this code is inside, so the
          // recovery has to be scheduled from outside it.
          const timer = setTimeout(() => { void this.restartStream() }, 0)
          timer.unref?.()
        }
      })
      .catch((error) => this.logger?.warn?.(`profile swap failed: ${error.message}`))
    await this.streamTask
    if (applied !== true) return
    streamLog(`profile sid=${stream.sessionId.slice(-6)} now=${this.profile} q=${params.quality} ${params.maxWidth}x${params.maxHeight}`)
    this.broadcast({ type: 'profile', profile: this.profile, quality: params.quality }, stream.sessionId)
  }

  /** Start the real screencast for one session (it becomes the active tab). */
  async startStream(sessionId) {
    // [dsh-rc5 fix] Wake the tab on demand instead of silently returning: a
    // reaped browser or a restarted host leaves the panel attached to nothing,
    // and the old early return made that state permanent until the user typed.
    let record = this.manager.session(sessionId)
    if (record === undefined) {
      record = await this.manager.ensureSession(sessionId).catch(() => undefined)
    }
    if (record === undefined) {
      this.logger?.debug?.(`stream requested for ${sessionId} without a tab`)
      return
    }
    const page = record.page
    const stream = { sessionId, page, detach: [] }
    // Touch the watchdog state but never reset it: a restart is exactly the case
    // the backoff has to survive.
    this.healthOf(sessionId)
    this.stream = stream
    await this.manager.activateSession(sessionId)
    // Activation drops the emulated viewport, and every path that starts a stream
    // ends up here — including the plain `sync()` one that a focus request takes.
    // Restoring it anywhere else leaves that path unguarded, which is exactly how
    // the panel ended up measuring a 16:10 page while asking for 0.75.
    await this.manager.restoreViewport(sessionId)
    stream.detach.push(
      page.on('Page.screencastFrame', (params) => {
        void this.onFrame(params, sessionId)
      }),
      page.on('Page.frameNavigated', () => {
        void this.pushState()
      }),
    )
    // A fresh stream starts still: whatever profile the previous one was left in
    // belongs to a gesture that has long ended, and starting coarse would show
    // the first frame of a new panel visibly soft.
    clearTimeout(this.profileTimer)
    this.profileTimer = undefined
    this.profile = 'sharp'
    await page.send('Page.startScreencast', this.streamParams())
    this.broadcast({ type: 'stream', mode: 'screencast' }, sessionId)
    // Seed the rate window even though a still page emits no frames: without an
    // entry the panel cannot tell "nothing is moving" from "no measurement yet",
    // and the status line would simply stay blank.
    if (!this.frameStats.has(sessionId)) this.frameStats.set(sessionId, { count: 0, since: Date.now() })
    this.logger?.debug?.(`screencast started (${sessionId})`)
  }

  /** Stop the active screencast, keeping the emulated viewport in place. */
  async stopStream() {
    const stream = this.stream
    if (stream === undefined) return
    this.stream = undefined
    // No pipe to sharpen: a pending walk back to `sharp` would fire at a stream
    // that no longer exists and only log a failure.
    clearTimeout(this.profileTimer)
    this.profileTimer = undefined
    this.profile = 'sharp'
    for (const off of stream.detach) off()
    // Only the screencast stops here: clearing the emulated viewport as well
    // would flip the page between two sizes on every switch, and a panel
    // mid-mapping would then aim at the wrong coordinates.
    await stream.page.send('Page.stopScreencast').catch(() => {})
    this.logger?.debug?.(`screencast stopped (${stream.sessionId})`)
  }

  /**
   * Restart the active screencast so a new frame ceiling takes effect.
   *
   * `Page.startScreencast` fixes `maxWidth`/`maxHeight` for the whole session, so
   * a viewport change has to bounce the stream — otherwise Chrome keeps
   * downscaling every frame to the old ceiling and the added sharpness is lost.
   */
  async restartStream() {
    const sessionId = this.watched
    if (sessionId === undefined) return
    this.streamTask = this.streamTask
      .then(async () => {
        await this.stopStream()
        await this.startStream(sessionId)
      })
      .catch((error) => this.logger?.warn?.(`screencast restart failed: ${error.message}`))
    await this.streamTask
  }

  /** Fan one JPEG frame of a session to that session's panels. */
  async onFrame(params, sessionId) {
    const stream = this.stream
    if (stream === undefined || stream.sessionId !== sessionId) return
    let payload
    try {
      payload = Buffer.from(params.data, 'base64')
    } catch {
      return
    }
    // A frame proves the pipe is alive, so the watchdog starts over.
    const health = this.healthOf(sessionId)
    health.lastFrameAt = Date.now()
    health.gate = STALL_BASE_MS
    this.countFrame(sessionId, payload.length)
    this.observeFrameBytes(payload.length)
    // Acknowledge **first**: Chrome will not capture the next frame until this
    // one is acked, so waiting for the fan-out (up to seven socket writes per
    // viewer) would put that write cost in front of every frame's capture. The
    // ack is fire-and-forget for the same reason.
    if (params.sessionId !== undefined) {
      stream.page.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
    }
    const limit = this.bufferedLimit(payload.length)
    // With an <img> viewer attached, the WebSocket panel is input-only.
    const httpOnly = this.hasMjpegViewer(sessionId)
    const viewers = []
    for (const connection of this.connectionsFor(sessionId)) {
      if (httpOnly && !(connection instanceof MjpegSink)) continue
      viewers.push(connection)
    }
    if (viewers.length === 0) return
    // Slow the source down while the viewer is still busy with earlier frames.
    // Gating here is what keeps a video from queueing four frames of lag; the
    // frame is already acked above, so Chrome keeps capturing either way.
    let backlog = 0
    for (const connection of viewers) backlog = Math.max(backlog, connection.bufferedAmount ?? 0)
    const interval = this.frameInterval(backlog)
    const now = Date.now()
    if (interval > 0 && now - (health.lastSentAt ?? 0) < interval) {
      this.framesGated += 1
      return
    }
    health.lastSentAt = now
    for (const connection of viewers) {
      if (connection.bufferedAmount > limit) {
        this.framesDropped += 1
        continue
      }
      connection.sendBinary(payload)
    }
  }

  /** Poll one frame for a session that cannot own the foreground. */
  startPoller(sessionId) {
    const timer = setInterval(() => {
      void this.pollOnce(sessionId)
    }, this.pollMs)
    timer.unref?.()
    this.pollers.set(sessionId, { timer, busy: false, lastFrameAt: 0 })
    this.broadcast({ type: 'stream', mode: 'poll' }, sessionId)
  }

  stopPoller(sessionId) {
    const state = this.pollers.get(sessionId)
    if (state === undefined) return
    clearInterval(state.timer)
    this.pollers.delete(sessionId)
  }

  async pollOnce(sessionId) {
    const state = this.pollers.get(sessionId)
    if (state === undefined || state.busy) return
    const targets = this.connectionsFor(sessionId)
    if (targets.length === 0) return
    const record = this.manager.session(sessionId)
    if (record === undefined) return
    state.busy = true
    const startedAt = Date.now()
    try {
      // `optimizeForSpeed` matters here: a hidden tab is throttled, and the
      // default capture path measured ~190 ms against ~59 ms with this flag.
      const shot = await record.page.send('Page.captureScreenshot', { format: 'jpeg', quality: this.quality, optimizeForSpeed: true })
      const payload = Buffer.from(shot.data, 'base64')
      state.lastFrameAt = Date.now()
      this.pollFrames += 1
      this.countFrame(sessionId, payload.length)
      this.observeFrameBytes(payload.length)
      this.logger?.debug?.(`poll frame ok (${sessionId}) in ${Date.now() - startedAt}ms, ${payload.length} bytes`)
      const limit = this.bufferedLimit(payload.length)
      const httpOnly = this.hasMjpegViewer(sessionId)
      for (const connection of targets) {
        if (httpOnly && !(connection instanceof MjpegSink)) continue
        if (connection.bufferedAmount > limit) {
          this.framesDropped += 1
          continue
        }
        connection.sendBinary(payload)
      }
    } catch (error) {
      this.logger?.debug?.(`poll frame failed (${sessionId}) after ${Date.now() - startedAt}ms: ${error.message}`)
    } finally {
      state.busy = false
    }
  }

  /** Keep the 2.5s state poll (and the stall watchdog) running while panels exist. */
  ensureStateTimer() {
    if (this.connections.size === 0) {
      clearInterval(this.stateTimer)
      this.stateTimer = undefined
      return
    }
    if (this.stateTimer !== undefined) return
    this.stateTimer = setInterval(() => {
      void this.pushState()
      this.checkStreamHealth()
    }, STATE_POLL_MS)
    this.stateTimer.unref?.()
  }

  /**
   * Self-heal a stalled screencast: Chrome stops emitting frames if an
   * acknowledgement is ever lost, and the panel would sit on a frozen image.
   *
   * It cannot tell that apart from a page that simply did not change, so the
   * gate backs off every time a restart fails to produce a frame and is reset by
   * `onFrame`. See {@link STALL_BASE_MS}.
   */
  checkStreamHealth() {
    const stream = this.stream
    if (stream === undefined) return
    if (this.connectionsFor(stream.sessionId).length === 0) return
    // Gate on the hub-owned state, never on the stream object: `startStream()`
    // replaces that object on every restart and would silently reset the backoff.
    const health = this.healthOf(stream.sessionId)
    // A stall means **input produced no frame**, not "no frame for a while".
    // A page that reacts and then settles is perfectly healthy: after a single
    // scroll the frames stop because the page stopped moving, and judging that by
    // elapsed time restarted a live stream about eight seconds after every
    // interaction. Comparing the two timestamps is the honest test — and with no
    // input at all, `lastInputAt` is 0, so an untouched page is never a stall.
    if (health.lastFrameAt >= health.lastInputAt) return
    const now = Date.now()
    const waited = now - health.lastInputAt
    if (waited < health.gate) return
    // Claim the attempt **now**: `startStream()` is asynchronous, so without this
    // the next tick (2.5 s later) would judge the same stale input again and queue
    // a second restart before the first finished.
    health.lastInputAt = now
    health.gate = Math.min(health.gate * 2, STALL_MAX_MS)
    this.logger?.warn?.(
      `screencast produced no frame for ${Math.round(waited / 1000)}s after input for ${stream.sessionId} — restarting (next check in ${Math.round(health.gate / 1000)}s)`,
    )
    const sessionId = stream.sessionId
    this.streamTask = this.streamTask
      .then(async () => {
        await this.stopStream()
        await this.startStream(sessionId)
      })
      .catch((error) => this.logger?.warn?.(`screencast restart failed: ${error.message}`))
  }

  /**
   * Whether a native panel can serve this session's tool calls.
   *
   * @param sessionId - the calling session.
   * @returns true when a mounted panel registered itself for that session.
   */
  guestAvailable(sessionId) {
    // A page in a real browser window is not the panel's to answer for. Even a
    // stale guest that re-mounts after the switch must not win routing back.
    if (this.windowed.has(sessionId)) return false
    const connection = this.guestGlue.get(sessionId)
    if (connection === undefined) return false
    return connection.closed !== true
  }

  /** The page now lives in a real browser window; the panel must stay out of routing. */
  markWindowed(sessionId) {
    this.windowed.add(sessionId)
    // Clear any leftover panel guest handle or pending reclaim timer so the
    // sweeper cannot later reclaim this session and close the window's only tab.
    clearTimeout(this.reclaimWatch.get(sessionId))
    this.reclaimWatch.delete(sessionId)
    this.reclaiming.delete(sessionId)
    this.guestGlue.delete(sessionId)
    // Stop any active screencast/poller immediately while the page is windowed.
    void this.sync()
  }

  /** The page is back on a panel layer; the guest may take routing again. */
  clearWindowed(sessionId) {
    this.windowed.delete(sessionId)
  }

  /**
   * Every session is back on a panel layer.
   *
   * A real window is one process for **all** conversations, so closing it (or a
   * fallback after somebody closed it) releases every session at once — clearing
   * one id per conversation would leave the rest marked `windowed` forever, with
   * no window left to answer for them.
   */
  clearWindowedAll() {
    const had = this.windowed.size > 0
    this.windowed.clear()
    return had
  }

  /**
   * Run one operation inside a native panel's guest and wait for its answer.
   *
   * This is a plain request/response over the panel's own socket: the panel owns the
   * page, so every question about that page has to be asked there. A timeout is not
   * optional — the panel can be closed, crashed or stuck on a modal dialog, and a
   * tool call that hangs forever is worse than one that reports a reason.
   *
   * @param sessionId - the calling session.
   * @param method - operation name the panel understands.
   * @param params - method arguments; must be JSON-serializable.
   * @param options - `timeoutMs` budget.
   * @returns the panel's result.
   */
  async callGuest(sessionId, method, params = {}, { timeoutMs = 30_000 } = {}) {
    const connection = this.guestGlue.get(sessionId)
    if (connection === undefined || connection.closed === true) {
      throw new Error('guest-unavailable: no native browser panel is mounted for this session')
    }
    const id = (this.guestSeq += 1)
    // Hold the residency open for the whole round trip. A call in flight is the
    // clearest possible "in use", and reclaiming the page mid-call would make the
    // answer describe a browser that no longer exists.
    this.residency.enter(sessionId)
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.guestPending.delete(id)
          reject(new Error(`guest timeout: ${method} did not answer in ${timeoutMs} ms (is the panel busy with a dialog?)`))
        }, timeoutMs)
        this.guestPending.set(id, { resolve, reject, timer, connection })
        try {
          connection.sendJson({ type: 'guest-call', id, method, params })
        } catch (error) {
          this.guestPending.delete(id)
          clearTimeout(timer)
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })
    } finally {
      this.residency.leave(sessionId)
    }
  }

  /** Fail every outstanding call for one connection (it went away). */
  dropGuest(connection) {
    for (const [sessionId, held] of this.guestGlue) {
      if (held === connection) this.guestGlue.delete(sessionId)
    }
    for (const [id, pending] of this.guestPending) {
      // The id space is global and several sessions can have a panel mounted at
      // once (`keepMounted`), so a disconnect must only fail *its own* calls.
      // Clearing the whole map failed a healthy session's in-flight call with
      // `guest-disconnected` whenever a different panel went away (2026-11-30).
      if (pending.connection !== connection) continue
      clearTimeout(pending.timer)
      pending.reject(new Error(`guest-disconnected`))
      this.guestPending.delete(id)
    }
  }

  /** Push per-session state (and the overview) to the panels that care. */
  async pushState({ force = false } = {}) {
    const sessions = new Set()
    for (const connection of this.connections) sessions.add(connection.sessionId)
    for (const sessionId of sessions) {
      // Native panel sessions are painted by their guest; a periodic 2.5 s push has
      // no reason to evaluate JS in the hidden host tab over CDP. Read the record
      // the guest keeps fresh through view-nav instead. This holds for forced
      // pushes too: the host tab no longer follows native navigation, so asking it
      // over CDP would read back the stale URL and overwrite the fresh record.
      // Windowed sessions and the headless poller path still ask the page itself.
      const light = this.guestAvailable(sessionId) === true
      const status = await this.manager.status(sessionId, { light }).catch(() => undefined)
      if (status === undefined) continue
      const measured = this.takeWindow(sessionId)
      const next = {
        type: 'state',
        sessionId,
        running: status.running,
        mode: status.mode,
        open: status.session?.open === true,
        url: status.session?.url ?? null,
        title: status.session?.title ?? null,
        // Only a change here means "the AI navigated". A panel showing a native
        // guest loads the host's URL on this signal and ignores it otherwise, so
        // the human's own navigation is never undone.
        navSeq: this.manager.navSeq ?? 0,
        viewport: status.session?.viewport ?? null,
        stream: this.watched === sessionId ? 'screencast' : this.pollers.has(sessionId) ? 'poll' : 'idle',
        fps: measured?.fps ?? null,
        human: this.human.snapshot(sessionId) ?? null,
        // The panel's tick box reads this, and so does the "who holds a real
        // browser" list: pinning is per conversation, not per host.
        pinned: this.residency.isPinned(sessionId),
        // True while the page lives in a real browser window: the panel must not
        // mount a guest then, or routing flips back to the panel (see `windowed`).
        windowed: this.windowed.has(sessionId),
      }
      const previous = this.lastStates.get(sessionId)
      const changed =
        force ||
        previous === undefined ||
        previous.url !== next.url ||
        previous.title !== next.title ||
        previous.open !== next.open ||
        previous.running !== next.running ||
        JSON.stringify(previous.human) !== JSON.stringify(next.human) ||
        previous.pinned !== next.pinned ||
        previous.windowed !== next.windowed ||
        previous.stream !== next.stream ||
        previous.fps !== next.fps
      this.lastStates.set(sessionId, next)
      // Only a changed state is worth a line. A heartbeat used to be written on
      // every 2.5 s push, idle or not — that is what pushed this file into the
      // megabytes; the numbers that matter travel with the change itself.
      if (!changed) continue
      if (measured !== undefined) {
        const panels = this.connectionsFor(sessionId)
        const buffered = panels.map((connection) => connection.bufferedAmount).join('/') || '-'
        // Duck-typed so the hub never has to import the sink: `frames` is the
        // number of parts actually written to an HTTP viewer. A still `mjpeg=0`
        // alongside growing CDP frames means the shell buffered the forwarded
        // stream instead of passing it through.
        const viewers = panels.filter((connection) => typeof connection.frames === 'number')
        const written = viewers.length === 0 ? '' : ` mjpeg=${viewers.map((viewer) => `${viewer.frames}/${Math.round(viewer.bytes / 1024)}k`).join('/')}`
        streamLog(
          `state sid=${sessionId.slice(-6)} stream=${next.stream} fps=${measured.fps} frames=${measured.frames} ` +
            `kb=${Math.round(measured.bytes / 1024)} limit=${this.maxWidth}x${this.maxHeight} q=${this.quality} ` +
            `dropped=${this.framesDropped} gated=${this.framesGated} buffered=${buffered} panels=${panels.length}${written}`,
        )
      }
      this.broadcast(next, sessionId)
    }
    const overview = {
      type: 'sessions',
      running: this.manager.cdp !== undefined,
      sessions: this.manager.listSessions(),
      pending: this.human.snapshotAll(),
      watched: this.watched ?? null,
    }
    const signature = JSON.stringify(overview)
    if (force || signature !== this.lastOverview) {
      this.lastOverview = signature
      this.broadcast(overview)
    }
  }

  /**
   * Close real browsers nobody is using.
   *
   * This is memory management, not routing. It runs on a slow timer, only touches
   * sessions the policy already calls idle, and **never** substitutes the headless
   * tab for a page someone can see: the panel is asked to unmount its guest, and
   * tool calls stop being routed only once the panel confirms it is gone. A panel
   * that does not answer keeps its guest — an unused browser is a much smaller
   * problem than an agent acting on a page the human is not looking at.
   *
   * @param options - clock injection for tests.
   * @returns the sessions that were asked to let go.
   */
  async reapOnce({ now = Date.now() } = {}) {
    // Never reclaim a session whose page lives in a real browser window: closing
    // its session tab would terminate the standalone window under the human.
    const live = [...this.guestGlue.keys()].filter((sessionId) => !this.windowed.has(sessionId))
    if (live.length === 0) return []
    const doomed = this.residency.reap({
      live,
      hasPendingHuman: (sessionId) => this.human.has(sessionId) === true,
      isWatching: (sessionId) => {
        for (const connection of this.connections) {
          if (connection.sessionId === sessionId && connection.watching === true) return true
        }
        return false
      },
      now,
    })
    if (doomed.length === 0) return []
    return await this.requestReclaim(doomed, now)
  }

  /**
   * Ask the panels behind a chosen set of sessions to let their guests go.
   *
   * Shared by the idle sweeper and the human's 「释放闲置内存」 button, so both go
   * through the same last-moment re-checks and the same bounded wait for
   * `guest-gone`.
   *
   * @param doomed - session ids the policy selected.
   * @param now - clock for the idle figure written to the log.
   * @returns the ids actually asked (a session that became busy is skipped).
   */
  async requestReclaim(doomed, now = Date.now()) {
    const reclaimed = []
    for (const sessionId of doomed) {
      // Re-check at the last moment: a call or a hand-over may have started between
      // the policy snapshot and this line.
      if (this.residency.busy(sessionId) === true) continue
      if (this.human.has(sessionId) === true) continue
      const idled = Math.round((now - (this.residency.lastUsed.get(sessionId) ?? now)) / 60_000)
      streamLog(`reclaim ask sid=${sessionId.slice(-6)} idle=${idled}m`)
      this.reclaiming.add(sessionId)
      this.broadcast({ type: 'reclaim', sessionId }, sessionId)
      // The panel unmounts the guest and answers `guest-gone`; waiting for that
      // keeps routing and pixels describing the same browser. The timer is the
      // escape hatch for a panel that never answers (an older build, or one whose
      // socket died): after it, routing falls back rather than hanging forever.
      clearTimeout(this.reclaimWatch.get(sessionId))
      const timer = setTimeout(() => {
        this.reclaimWatch.delete(sessionId)
        if (this.guestGlue.has(sessionId) !== true) return
        streamLog(`reclaim forced sid=${sessionId.slice(-6)} (panel did not confirm)`)
        this.guestGlue.delete(sessionId)
        this.lostPanel.set(sessionId, { at: Date.now(), reason: 'reclaimed' })
        this.reclaiming.delete(sessionId)
        void this.releaseReclaimed(sessionId)
      }, 5_000)
      timer.unref?.()
      this.reclaimWatch.set(sessionId, timer)
      reclaimed.push(sessionId)
    }
    await this.pushState({ force: true })
    return reclaimed
  }

  /**
   * Free idle native panels immediately, ignoring the idle clock.
   *
   * This is what the settings dialog's 「释放闲置内存」 button calls. It is
   * deliberately conservative: a pinned conversation, a call in flight, an
   * unanswered hand-over, a page living in the real window and a panel somebody
   * is actually looking at all survive. Only guests nobody is watching are asked
   * to let go, and the panel still has the final word.
   *
   * @param options - clock injection for tests.
   * @returns the session ids asked to let go.
   */
  async reclaimNow({ now = Date.now() } = {}) {
    const live = [...this.guestGlue.keys()].filter((sessionId) => !this.windowed.has(sessionId))
    if (live.length === 0) return []
    const doomed = []
    for (const sessionId of live) {
      if (this.residency.isPinned(sessionId) === true) continue
      if (this.residency.busy(sessionId) === true) continue
      if (this.human.has(sessionId) === true) continue
      let watching = false
      for (const connection of this.connections) {
        if (connection.sessionId === sessionId && connection.watching === true) {
          watching = true
          break
        }
      }
      if (watching === true) continue
      doomed.push(sessionId)
    }
    if (doomed.length === 0) return []
    return await this.requestReclaim(doomed, now)
  }

  /**
   * Finish a reclaim by closing the session, not just unmounting its guest.
   *
   * Unmounting alone is undone by the panel: `open` is still true, so the native
   * surface mounts a fresh webview within seconds. Measured 2026-11-28 with a cap
   * of one — two sessions, `guest gone` then `guest ready` twelve seconds later,
   * once a minute, forever: the page reloaded under the human and the cap freed
   * nothing. Closing the session is what makes "let it go" stick, because the next
   * state push says `open: false` and the panel stops remounting; the following
   * tool call re-creates the browser on demand, which is what the policy promised.
   *
   * @param sessionId - the session whose real browser was reclaimed.
   */
  async releaseReclaimed(sessionId) {
    try {
      await this.manager.closeSession(sessionId, { reason: 'reclaimed' })
    } catch (error) {
      this.logger?.debug?.(`reclaim close failed: ${error?.message ?? error}`)
    }
    await this.pushState({ force: true }).catch(() => {})
  }

  /**
   * Wait for this session's panel to announce a guest.
   *
   * A hand-over is only honest if the human's screen is showing the page the agent
   * is stuck on. The panel is opened by a state push and mounts asynchronously, so
   * the caller waits a moment instead of assuming the tab appeared the instant it
   * was asked for. Bounded on purpose: a deployment with no panel must get its
   * answer (and its own honest failure), not a hang.
   *
   * @param sessionId - the session whose panel should appear.
   * @param timeoutMs - budget.
   * @returns whether a guest answered in time.
   */
  async waitForGuest(sessionId, timeoutMs = 4_000) {
    if (this.guestAvailable(sessionId) === true) return true
    const deadline = Date.now() + Math.max(0, timeoutMs)
    while (Date.now() < deadline) {
      await sleep(120)
      if (this.guestAvailable(sessionId) === true) return true
    }
    return this.guestAvailable(sessionId) === true
  }

  /**
   * Take (and clear) the "your panel went away" notice for one session.
   *
   * Clearing on read keeps it a one-shot: the agent is told once that it is no
   * longer driving the human's browser, and afterwards a fallback to the headless
   * tab is just the normal state it chose to continue in.
   *
   * @param sessionId - the calling session.
   * @returns `{ at, reason }` when the panel left and has not returned.
   */
  /**
   * Which surface a session's panel last reported.
   *
   * `float` when the human popped the tab out into a floating panel, `sidebar`
   * when it sits docked. `undefined` means no panel is connected at all — the
   * caller decides between the visible window and the invisible tab from there.
   */
  surfaceOf(sessionId) {
    // Newest report wins. A session can have more than one connection (two tabs,
    // or a panel that reconnected without the old one closing cleanly), and taking
    // the *first* match meant a stale `float` beat the live `sidebar` forever — the
    // tools then described a docked page as floating while the guest measured
    // 667x921 (measured 2026-11-27).
    let best
    for (const connection of this.connections) {
      if (connection.sessionId !== sessionId) continue
      if (connection.surface !== 'float' && connection.surface !== 'sidebar') continue
      if (best === undefined || (connection.surfaceAt ?? 0) >= (best.surfaceAt ?? 0)) best = connection
    }
    return best?.surface
  }

  takeLostPanel(sessionId) {
    const lost = this.lostPanel.get(sessionId)
    if (lost === undefined) return undefined
    this.lostPanel.delete(sessionId)
    return lost
  }

  /** Replay one panel message into that panel's own session. */
  async handleMessage(connection, message) {
    const sessionId = connection.sessionId
    if (message.type === 'guest-ready') {
      // This panel owns a real guest and is willing to act as the browser for its
      // session. From here on, tool calls go to it rather than to the headless tab.
      this.guestGlue.set(sessionId, connection)
      // A returning panel cancels any "your browser went away" notice: the person
      // came back before the agent ever acted on it.
      this.lostPanel.delete(sessionId)
      // A newly mounted guest counts as use: without this the sweeper would see a
      // session it has no record of and could reclaim it on the very first tick.
      this.residency.touch(sessionId)
      streamLog(`guest ready sid=${sessionId.slice(-6)} pinned=${this.residency.isPinned(sessionId)}`)
      return
    }
    if (message.type === 'guest-gone') {
      // The panel unmounted its guest (a reclaim, or the human closing it). Tool
      // calls for this session must stop being routed to a page that is gone.
      clearTimeout(this.reclaimWatch.get(sessionId))
      this.reclaimWatch.delete(sessionId)
      if (this.guestGlue.get(sessionId) === connection) this.guestGlue.delete(sessionId)
      const reclaimed = this.reclaiming.has(sessionId)
      this.lostPanel.set(sessionId, {
        at: Date.now(),
        reason: reclaimed ? 'reclaimed' : 'closed',
      })
      this.reclaiming.delete(sessionId)
      streamLog(`guest gone sid=${sessionId.slice(-6)}`)
      if (reclaimed && !this.windowed.has(sessionId)) await this.releaseReclaimed(sessionId)
      return
    }
    if (message.type === 'residency') {
      // The panel's tick box. Pinning is the human's promise that this conversation
      // keeps its real browser no matter how long it sits idle.
      const pinned = this.residency.setPinned(sessionId, message.pinned === true)
      streamLog(`pin ${pinned ? 'on' : 'off'} sid=${sessionId.slice(-6)}`)
      await this.pushState({ force: true })
      return pinned
    }
    if (message.type === 'guest-result') {
      const pending = this.guestPending.get(message.id)
      if (pending === undefined) return
      this.guestPending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.ok === true) pending.resolve(message.result)
      else pending.reject(new Error(String(message.error ?? 'guest call failed')))
      return
    }
    if (message.type === 'native') {
      // This panel shows a real guest, so it is not a viewer: it must not hold a
      // screencast, and it must not keep a poller alive either.
      connection.native = true
      // Deliberately *not* touching `watching`. These are two different questions:
      // "am I a viewer of a pixel stream" (no) and "is somebody looking at this
      // browser right now" (the panel tells us separately with focus/blur).
      // Setting `watching = false` here is what made the residency guard a dead
      // letter: every native panel reported "nobody is watching" forever, so an
      // idle browser was reclaimed even while a person was staring at it.
      await this.sync()
      return
    }
    if (message.type === 'focus') {
      connection.watching = true
      connection.focusedAt = ++this.focusSeq
      await this.sync()
      return
    }
    if (message.type === 'blur') {
      connection.watching = false
      await this.sync()
      return
    }
    /**
     * Which surface this panel is drawn on.
     *
     * The Sidebar moves a tab between a docked pane and a floating panel without
     * telling anyone; the tab keeps its id and its body, so from the host's side
     * nothing changes except where the human sees it. The panel knows (it reads
     * `useTabInfo().panel.isFloating`) and says so, because the answer to "where
     * is the page right now" is part of how the model decides what to do next.
     */
    if (message.type === 'surface') {
      connection.surface = message.floating === true ? 'float' : 'sidebar'
      connection.surfaceAt = Date.now()
      await this.sync()
      return
    }
    if (message.type === 'human-done' || message.type === 'human-reply') {
      const extra = message.type === 'human-reply'
        ? { reply: typeof message.text === 'string' ? message.text : '' }
        : message.note !== undefined ? { note: message.note } : {}
      const settled = this.human.done(message.requestId, extra)
      if (settled === true) {
        streamLog(`human-done ok sid=${sessionId.slice(-6)} id=${message.requestId}`)
        return settled
      }
      {
        // A click that settles nothing used to vanish without a trace, and the symptom
        // the human saw was "I pressed 我已完成 and the agent kept waiting". Record it,
        // and re-push state so the panel stops showing a request the broker no longer
        // has (the usual cause: the panel's copy is older than the live request).
        streamLog(`human-done ignored sid=${sessionId.slice(-6)} id=${message.requestId} pending=${this.human.has(sessionId)}`)
        await this.pushState({ force: true })
      }
      return settled
    }
    if (message.type === 'viewport') {
      if (this.fitPanelAspect !== true) return
      // Rate limit. A feedback loop is possible here — restarting the stream
      // changes what the panel paints, which can nudge its measured aspect, which
      // asks for another restart — and the measured symptom of that loop was a
      // screencast that started and stopped every 2~3 ms, delivering no frames at
      // all. Half a second between shapes is imperceptible and breaks the loop.
      const now = Date.now()
      if (now - (this.lastViewportAt ?? 0) < 500) return
      this.lastViewportAt = now
      const applied = await this.manager.fitViewport(sessionId, message.aspect)
      if (applied === undefined) return
      // The frame ceiling tracks the viewport: it is the last thing that would
      // silently undo the change, by downscaling every frame back to 1440×900.
      //
      // It is also capped by the panel's own physical width. A 2160 px frame in a
      // 1700 px panel looks identical after the browser scales it down, but costs
      // 40% more bandwidth and decode time — and decode time is what limits the
      // panel's frame rate.
      const ceiling = Math.round(applied.width * this.renderScale)
      const requested = Number(message.pixelWidth)
      const capped =
        Number.isFinite(requested) && requested >= 320 ? Math.min(ceiling, Math.round(requested)) : ceiling
      // The frame ceiling follows the viewport that was **actually** applied, not
      // the aspect the panel asked for: the height clamp above can leave a shaped
      // viewport shorter than the panel's shape, and dividing by the requested
      // aspect would then stretch every frame to a ratio the page never had.
      const nextHeight = Math.round(capped * (applied.height / applied.width))
      const limitChanged = this.maxWidth !== capped || this.maxHeight !== nextHeight
      this.maxWidth = capped
      this.maxHeight = nextHeight
      // Nothing about the stream changed: restarting it would only cost frames.
      if (applied.changed !== true && limitChanged !== true) return
      await this.restartStream()
      await this.pushState({ force: true })
      return
    }
    if (message.type === 'view-nav') {
      // The human navigated inside the native guest. Follow them, or the AI's next
      // tool call would operate the page the human already left. The guest is the
      // one on screen, so it is the truth and the host catches up to it.
      const url = typeof message.url === 'string' ? message.url : ''
      if (url === '') return
      // A native panel IS the page the human sees. Reloading the same heavy page
      // in the hidden host Chrome only to keep a record in sync doubled memory and
      // CPU for a picture nobody paints (AI Studio, Discord and video sites were
      // the worst). Record the URL and let the guest stay the source of truth;
      // the hidden tab is brought back only when a tool actually needs it.
      if (this.guestAvailable(sessionId) === true) {
        const title = typeof message.title === 'string' && message.title !== '' ? message.title : undefined
        let changed = true
        if (typeof this.manager.recordUrl === 'function') {
          changed = this.manager.recordUrl(sessionId, url, title) !== false
        } else {
          const record = this.manager.session(sessionId)
          const before = record === undefined ? undefined : `${record.url}\u0000${record.title ?? ''}`
          if (record !== undefined) {
            record.url = url
            if (title !== undefined) record.title = title
          }
          try {
            this.manager.lastUrls?.set?.(sessionId, url)
          } catch {
            /* a test double may not carry lastUrls */
          }
          changed = record === undefined ? true : before !== `${record.url}\u0000${record.title ?? ''}`
        }
        // A repeat of the URL and title already recorded (a late title event for
        // the same page) is not news: pushing state would re-render for nothing.
        if (changed !== false) void this.pushState({ force: true }).catch(() => {})
        return
      }
      const record = this.manager.session(sessionId)
      if (record === undefined) return
      let current = ''
      try {
        current = typeof record.page?.url === 'function' ? record.page.url() : ''
      } catch {
        /* a page mid-teardown has no URL */
      }
      if (current === url) return
      // One follow at a time, and only the newest one matters. The human can click
      // three links faster than a page loads; queueing them would walk the host
      // through every intermediate page, and awaiting inside this message handler
      // would stall the socket — input, human replies and state pushes included.
      this.followTarget = url
      if (this.following === true) return
      this.following = true
      void (async () => {
        try {
          while (typeof this.followTarget === 'string' && this.followTarget !== '') {
            const target = this.followTarget
            this.followTarget = ''
            try {
              await this.manager.navigate(sessionId, target, { intent: 'follow' })
            } catch {
              /* the guest is already there; a failed follow-up needs no banner */
            }
          }
        } finally {
          this.following = false
          await this.pushState({ force: true }).catch(() => {})
        }
      })()
      return
    }
    if (message.type === 'probe') {
      // One-off diagnostics from the panel about the native surface. Written to
      // the stream log because the panel has no console the maintainer can read.
      streamLog(`client-probe sid=${sessionId.slice(-6)} ${JSON.stringify(message.data ?? {})}`)
      return
    }
    if (message.type === 'metrics') {
      // The panel's own numbers: how long a frame takes to decode and to paint.
      // Without these a low rate can only be guessed at.
      streamLog(
        `client sid=${sessionId.slice(-6)} frames=${message.frames} kb=${Math.round(Number(message.bytes ?? 0) / 1024)} ` +
          `decodeAvg=${message.decodeAvg}ms paintAvg=${message.paintAvg}ms dropped=${this.framesDropped}`,
      )
      return
    }
    if (message.type === 'play') {
      await this.seedFrame(connection)
      return
    }
    if (message.type === 'open') {
      await this.manager.ensureSession(sessionId, { url: typeof message.url === 'string' ? message.url : undefined })
      await this.sync()
      await this.pushState({ force: true })
      return
    }
    if (message.type === 'close') {
      this.human.cancel(sessionId, 'session closed by the human')
      await this.manager.closeSession(sessionId, { reason: 'closed from the panel' })
      await this.sync()
      await this.pushState({ force: true })
      return
    }
    if (message.type === 'nav') {
      const action = message.action
      if (action === 'back') await this.manager.goBack(sessionId)
      else if (action === 'forward') await this.manager.goForward(sessionId)
      else if (action === 'reload') await this.manager.reload(sessionId)
      await this.pushState({ force: true })
      return
    }
    if (message.type === 'download') {
      // The human clicked a download link in the panel. The host cancels the real
      // download for this session, so the page fetched the bytes and parked them;
      // writing them here is the only way the click can produce a file.
      try {
        const saved = await saveDownload({ name: message.name, base64: message.base64, dir: this.downloadDir })
        connection.sendJson({ type: 'download-saved', ...saved })
      } catch (error) {
        connection.sendJson({ type: 'download-failed', reason: String(error?.message ?? error) })
      }
      return
    }
    if (message.type !== 'input') return
    const record = this.manager.session(sessionId)
    if (record === undefined) return
    const page = record.page
    this.manager.touch()
    const input = message
    // Only inputs that are *expected* to change the picture reset the watchdog.
    // A bare `mouseMoved` over a static page repaints nothing, so counting it
    // would make a user who simply moves the mouse look like a stalled pipeline
    // and restart the stream every few seconds. The profile switch rides on the
    // same set of events for the same reason — hovering must not drop sharpness.
    // A move *with a button held* is a drag, and that does repaint.
    if (input.kind !== 'mouse' || input.event !== 'move' || Boolean(input.buttons)) {
      this.healthOf(sessionId).lastInputAt = Date.now()
      this.noteActivity()
    }
    const mask = modifierMask(input.modifiers)
    if (input.kind === 'mouse') {
      const event = input.event
      const type = event === 'move' ? 'mouseMoved' : event === 'down' ? 'mousePressed' : 'mouseReleased'
      await page.send('Input.dispatchMouseEvent', {
        type,
        x: Math.round(input.x),
        y: Math.round(input.y),
        button: input.button ?? 'left',
        buttons: type === 'mouseReleased' || type === 'mouseMoved' ? 0 : 1,
        clickCount: input.clickCount ?? (type === 'mouseMoved' ? 0 : 1),
        modifiers: mask,
      })
      return
    }
    if (input.kind === 'wheel') {
      await page.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: Math.round(input.x),
        y: Math.round(input.y),
        deltaX: input.deltaX ?? 0,
        deltaY: input.deltaY ?? 0,
        modifiers: mask,
      })
      return
    }
    if (input.kind === 'text') {
      if (typeof input.text === 'string' && input.text !== '') await page.send('Input.insertText', { text: input.text })
      return
    }
    if (input.kind === 'key') {
      const down = input.event !== 'up'
      const common = {
        key: input.key,
        code: input.code ?? undefined,
        windowsVirtualKeyCode: input.keyCode ?? undefined,
        nativeVirtualKeyCode: input.keyCode ?? undefined,
        modifiers: mask,
      }
      if (down) {
        const printable = typeof input.text === 'string' && input.text !== '' && mask === 0
        await page.send('Input.dispatchKeyEvent', {
          type: printable ? 'keyDown' : 'rawKeyDown',
          ...common,
          ...(printable ? { text: input.text, unmodifiedText: input.text } : {}),
        })
      } else {
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common })
      }
    }
  }

  /** Send one freshly captured frame to a single panel (fills a blank canvas). */
  async seedFrame(connection) {
    try {
      const record = this.manager.session(connection.sessionId)
      if (record === undefined) return
      const shot = await record.page.send('Page.captureScreenshot', { format: 'jpeg', quality: this.quality })
      connection.sendBinary(Buffer.from(shot.data, 'base64'))
    } catch (error) {
      this.logger?.debug?.(`seed frame failed: ${error.message}`)
    }
  }

  /** Stop every stream and poller, then drop the panels (plugin dispose). */
  async close() {
    for (const sessionId of [...this.pollers.keys()]) this.stopPoller(sessionId)
    clearInterval(this.stateTimer)
    this.stateTimer = undefined
    clearTimeout(this.profileTimer)
    this.profileTimer = undefined
    await this.streamTask.catch(() => {})
    await this.stopStream()
    for (const connection of this.connections) connection.close(1001, 'plugin unloading')
    this.connections.clear()
    await sleep(0)
  }
}
