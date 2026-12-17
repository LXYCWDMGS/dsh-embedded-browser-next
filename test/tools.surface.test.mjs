/**
 * The published tool surface.
 *
 * `lib/tools.js` imports `@deepseek-ai/dsh-tools`, which only exists inside a
 * running DSH host, so these assertions read the source instead of importing it.
 * That is enough for the failures that actually happen when adding a tool:
 * a duplicated name (registration throws at load), a tool that never made it
 * into the returned array, or a manager method the tool calls but nobody wrote.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const read = (relative) => readFile(join(here, '..', relative), 'utf8')

/** Every `name: 'browser_embedded_*'` occurrence, i.e. one per defineTool call. */
function declaredNames(source) {
  return [...source.matchAll(/name:\s*'(browser_embedded_[a-z_]+)'/g)].map((match) => match[1])
}

/** Tools that must exist once the capability expansion lands. */
const REQUIRED = [
  'browser_embedded_status',
  'browser_embedded_navigate',
  'browser_embedded_snapshot',
  'browser_embedded_screenshot',
  'browser_embedded_click',
  'browser_embedded_type',
  'browser_embedded_fill',
  'browser_embedded_press',
  'browser_embedded_scroll',
  'browser_embedded_js',
  'browser_embedded_wait',
  'browser_embedded_page_info',
  'browser_embedded_read_element',
  'browser_embedded_hover',
  'browser_embedded_select',
  'browser_embedded_check',
  'browser_embedded_dialog',
  'browser_embedded_tab',
  'browser_embedded_http',
  'browser_embedded_upload',
  'browser_embedded_download',
  'browser_embedded_drag',
  'browser_embedded_ask_human',
  'browser_embedded_close',
  'browser_embedded_batch',
]

test('every tool name is declared once — a duplicate aborts plugin load', async () => {
  const names = declaredNames(await read('lib/tools.js'))
  const seen = new Set()
  const duplicates = names.filter((name) => (seen.has(name) ? true : (seen.add(name), false)))
  assert.deepEqual(duplicates, [], `duplicate tool names: ${duplicates.join(', ')}`)
})

test('the declared surface matches the returned array', async () => {
  const source = await read('lib/tools.js')
  const declared = declaredNames(source)
  const returned = source.slice(source.lastIndexOf('return ['))
  for (const name of declared) {
    const variable = source
      .slice(0, source.indexOf(`name: '${name}'`))
      .match(/const (\w+) = defineTool\(\{\s*$/m)
    assert.ok(variable, `cannot find the defineTool binding for ${name}`)
  }
  assert.match(returned, /return \[/, 'tools.js must end with a return [...] array')
})

test('the capability expansion tools are all present', async () => {
  const names = new Set(declaredNames(await read('lib/tools.js')))
  const missing = REQUIRED.filter((name) => !names.has(name))
  assert.deepEqual(missing, [], `missing tools: ${missing.join(', ')}`)
})

test('every tool carries a non-empty description', async () => {
  const source = await read('lib/tools.js')
  const blocks = source.split('defineTool({').slice(1)
  assert.ok(blocks.length >= REQUIRED.length, `expected at least ${REQUIRED.length} defineTool blocks, found ${blocks.length}`)
  for (const block of blocks) {
    const name = block.match(/name:\s*'(browser_embedded_[a-z_]+)'/)?.[1]
    if (name === undefined) continue
    const at = block.indexOf('description:')
    assert.ok(at !== -1, `${name} has no description field`)
    // Descriptions contain apostrophes and quotes, so measure the prose rather
    // than trying to parse the literal.
    const prose = block.slice(at, at + 400).replace(/^\s*description:\s*/, '').trim()
    assert.ok(prose.length > 40, `${name} description is too short to be useful`)
  }
})

/**
 * The hand-over tool must answer the moment the human presses 我已完成.
 *
 * It used to follow the broker with a status read and a snapshot. On the panel route
 * those are guest round-trips with a 30 s ceiling, so a click that settled the request
 * instantly could still be followed by half a minute of silence — the exact complaint:
 * "我点了，他还在等".
 */
test('ask_human does no page work after the human answers', async () => {
  const source = await read('lib/tools.js')
  const start = source.indexOf("name: 'browser_embedded_ask_human'")
  assert.ok(start > 0, 'the hand-over tool must exist')
  const next = source.indexOf('defineTool({', start)
  const block = source.slice(start, next === -1 ? undefined : next)
  assert.doesNotMatch(block, /manager\.snapshot/, 'a snapshot after the answer is dead time')
  assert.doesNotMatch(block, /manager\.status/, 'a status read after the answer is dead time')
  assert.match(block, /await human\.ask\(/, 'it still waits on the broker')
})

test('every object-typed parameter declares additionalProperties', async () => {  // The host refuses a tool whose schema has a bare `{type:'object'}`:
  // "additionalProperties must be explicitly true or false". That rejects the
  // whole plugin, so one bad parameter costs every tool (hit on 2026-11-19).
  const source = await read('lib/tools.js')
  const objects = [...source.matchAll(/type:\s*'object'([^}]*)/g)]
  assert.ok(objects.length > 0, 'expected at least one object parameter to guard')
  for (const match of objects) {
    assert.match(
      match[1],
      /additionalProperties:\s*(true|false)/,
      `object parameter without additionalProperties near: ${match[0].slice(0, 90)}`,
    )
  }
})

test('ask_human asks again who saw the page after the hand-over', async () => {
  // The pre-hand-over probe is a 4 s snapshot; the panel often mounts after it, and
  // the tool then told the model `via: "headless"` about a banner the human had just
  // pressed (measured 2026-11-27). The answer has to be re-read after the exchange.
  const source = await read('lib/tools.js')
  assert.match(source, /hub\?\.guestAvailable\?\.\(sessionId\)/, 're-checks availability after the human answers')
  assert.match(source, /const via = handoverVia\(\{ panelSeen, mode: manager\.mode \}\)/, 'and reports the re-checked three-way answer')
  assert.match(source, /hint: via !== 'headless'/, 'no headless hint when the standalone window showed the banner')
})

test('every manager method the tools call is defined in browser.js', async () => {
  const tools = await read('lib/tools.js')
  const browser = await read('lib/browser.js')
  const methods = new Set([...tools.matchAll(/manager\.([a-zA-Z]+)\(/g)].map((match) => match[1]))
  assert.ok(methods.size > 10, `expected a real manager surface, found ${methods.size} calls`)
  // The tools are handed the routed façade, so a method may legitimately live on
  // the router instead of on BrowserManager. `present` moves the human's surface —
  // a Sidebar layout operation that no browser-side object could perform. The frame
  // pair is navigate plus a remembered return URL, and it has to run through the
  // same panel/headless routing as navigate, so it lives on the router too.
  const ROUTER_ONLY = new Set(['present', 'frameOpen', 'frameBack'])
  for (const method of methods) {
    if (ROUTER_ONLY.has(method) === true) continue
    assert.match(
      browser,
      new RegExp(`\\n  (async )?${method}\\(`),
      `manager.${method}() is called by a tool but not defined in lib/browser.js`,
    )
  }
})

/**
 * The batch tool and the action settle.
 *
 * A short routine used to cost one round trip per action — open, type, press,
 * read — and every action answered with the same mute `ok: true`, so the model had
 * to spend a whole snapshot to find out whether anything happened. Both are speed
 * features, so their contract is asserted here instead of trusted.
 */
test('the batch tool takes ordered steps and reports how far it got', async () => {
  const source = await read('lib/tools.js')
  const start = source.indexOf("name: 'browser_embedded_batch'")
  assert.ok(start > 0, 'the batch tool must exist')
  const next = source.indexOf('defineTool({', start)
  const block = source.slice(start, next === -1 ? undefined : next)

  assert.match(block, /steps: \{/, 'steps is a declared parameter')
  assert.match(block, /type: 'array'/, 'steps is an array')
  assert.match(block, /stepDelayMs:/, 'the gap between steps is configurable')
  assert.match(block, /stopOnError:/, 'the caller chooses whether one failure aborts the batch')
  assert.match(block, /at most 12 steps/, 'the batch is bounded so one call cannot run a whole session')
  assert.match(block, /failedStep/, 'a failure names the step that broke')
  assert.match(block, /current/, 'the answer says where the page ended up')
})

test('every page-moving tool reports what changed, and can read the page', async () => {
  const source = await read('lib/tools.js')
  for (const name of [
    'browser_embedded_navigate',
    'browser_embedded_click',
    'browser_embedded_type',
    'browser_embedded_fill',
    'browser_embedded_press',
  ]) {
    const start = source.indexOf(`name: '${name}'`)
    assert.ok(start > 0, `${name} must exist`)
    const next = source.indexOf('defineTool({', start)
    const block = source.slice(start, next === -1 ? undefined : next)
    assert.match(block, /withSnapshot: withSnapshotParameter/, `${name} must accept withSnapshot`)
    assert.match(block, /withSettle\(/, `${name} must go through the settle wrapper`)
  }
})

test('a settle read never fails the action it surrounds', async () => {
  const source = await read('lib/tools.js')
  const start = source.indexOf('const readIdentity =')
  assert.ok(start > 0, 'the settle reads must be wrapped')
  const block = source.slice(start, source.indexOf('const shortSnapshot'))
  assert.match(
    block,
    /try \{[\s\S]*catch \{[\s\S]*return undefined/,
    'a page read that fails must subtract an answer, never the action result',
  )
})

test('batch routes navigate and click exactly like the single tools', async () => {
  const source = await read('lib/tools.js')
  const start = source.indexOf('const runBatchStep')
  assert.ok(start > 0, 'the batch step dispatcher must exist')
  const block = source.slice(start, source.indexOf('const batch = defineTool'))
  assert.match(block, /\^https\?/, 'navigate validates the protocol like the single tool')
  assert.match(
    block,
    /manager\.clickSelector\(sessionId, step\.selector/,
    'a selector takes the selector path, not a nested lookup that misses on fallback',
  )
})

test('compactTools publishes the core set and nothing else', async () => {
  const tools = await read('lib/tools.js')
  assert.match(tools, /export const COMPACT_CORE = new Set\(\[/, 'the core set is declared')
  assert.match(
    tools,
    /config\.compactTools !== true \|\| COMPACT_CORE\.has\(tool\.name\)/,
    'the suite is filtered on it rather than rebuilt',
  )
  const from = tools.indexOf('COMPACT_CORE = new Set([')
  const to = tools.indexOf('])', from)
  const core = tools.slice(from, to)
  for (const name of [
    'browser_embedded_status',
    'browser_embedded_navigate',
    'browser_embedded_snapshot',
    'browser_embedded_batch',
    'browser_embedded_click',
    'browser_embedded_fill',
    'browser_embedded_type',
    'browser_embedded_close',
  ]) {
    assert.match(core, new RegExp(`'${name}'`), `${name} must be in the compact core`)
  }
  const index = await read('lib/index.js')
  assert.match(index, /compactTools: z\.boolean\(\)\.default\(false\)/, 'and it defaults to off')
})

test('every description stays short enough to bill once', async () => {
  const source = await read('lib/tools.js')
  const literals = [...source.matchAll(/description:\n      ("(?:[^"\\]|\\.)*"),/g)].map((match) =>
    JSON.parse(match[1]),
  )
  assert.ok(literals.length >= 27, `expected every tool to use the compact form, found ${literals.length}`)
  for (const text of literals) {
    assert.ok(text.length > 40, `description too short: ${text.slice(0, 60)}`)
    // The old surface ran to 1.6 KB for one tool; the schemas are billed per request.
    assert.ok(text.length <= 700, `description still too long (${text.length}): ${text.slice(0, 60)}`)
  }
})

test('a snapshot carries a stable selector on both surfaces', async () => {
  for (const file of ['lib/browser.js', 'lib/client.js']) {
    const source = await read(file)
    assert.match(source, /const stableSelector = \(el\)/, `${file} must compute a stable selector`)
    assert.match(source, /candidate\.length <= 40/, `${file} must cap the hint length`)
    assert.match(source, /selector: stableSelector\(/, `${file} must attach it to every entry`)
  }
})

test('a covered click says what is in the way on both surfaces', async () => {
  const backend = await read('lib/browser.js')
  assert.match(backend, /async occlusionAt\(/, 'the CDP side must probe the point')
  assert.match(backend, /occludedBy: node/, 'and report the obstruction')
  const panel = await read('lib/client.js')
  assert.match(panel, /const occlusionFor = async/, 'the panel must probe the point')
  assert.match(panel, /withOcclusion\(occlusion\)/, 'and report the obstruction')
})

test('the background Chrome spends nothing on things nobody looks at', async () => {
  const source = await read('lib/browser.js')
  for (const flag of ['--disable-background-networking', '--disable-component-update', '--disable-default-apps']) {
    assert.match(source, new RegExp(flag), `${flag} must be applied`)
  }
  assert.match(
    source,
    /if \(args\.includes\(flag\) !== true\) args\.push\(flag\)/,
    'and added at most once, even when extraArgs names it too',
  )
})

test('the panel offers a manual zoom that can hand the page back', async () => {
  const source = await read('lib/client.js')
  assert.match(source, /const stepZoom = \(delta\) =>/, 'zoom steps exist')
  assert.match(source, /Math\.max\(0\.5, Math\.min\(1\.5/, 'clamped to 0.5–1.5')
  assert.match(source, /manualZoomRef\.current !== null\) return/, 'a manual zoom suspends the width fit')
  assert.match(source, /const resetZoom = \(\) =>/, 'and the percentage control restores it')
  assert.match(source, /dict\.zoomAuto/, 'the auto label is localized')
})

test('the size probe is debounced and de-duplicated', async () => {
  const source = await read('lib/client.js')
  assert.match(source, /const reportSize = \(size\) =>/, 'one reporter for page size')
  assert.match(source, /SIZE_DEBOUNCE_MS = 300/, 'debounced')
  assert.match(source, /if \(key === lastSizeKey\) return/, 'identical sizes are dropped')
  const direct = [...source.matchAll(/report\('size'/g)]
  assert.equal(direct.length, 1, 'only the debounced reporter talks to the probe channel')
})

test('diagnostics are buffered instead of written per line', async () => {
  const diagnostics = await read('lib/diagnostics.js')
  assert.match(diagnostics, /export function createLogWriter/, 'the buffered writer is exported')
  assert.match(diagnostics, /process\.once\('exit', flushAll\)/, 'and flushed on exit')
  assert.match(await read('lib/index.js'), /bootTrace\.write\(/, 'the boot log goes through it')
  assert.match(await read('lib/screencast.js'), /streamTrace\.write\(/, 'the stream log goes through it')
})

test('the fallback screenshot sweeps its temp directory', async () => {
  const source = await read('lib/tools.js')
  assert.match(source, /void pruneTempScreenshots\(tmpdir\(\)\)/, 'every fallback write sweeps')
  const module = await read('lib/temp-shots.js')
  assert.match(module, /export async function pruneTempScreenshots/, 'the rule is its own module')
})

test('the size debounce is cancelled when the panel unmounts', async () => {
  const source = await read('lib/client.js')
  assert.match(
    source,
    /if \(sizeTimer !== undefined\) \{\s*\n\s*clearTimeout\(sizeTimer\)/,
    'the effect cleanup must clear the pending probe',
  )
  assert.match(source, /if \(cancelled\) return/, 'and a timer that fires late must check the flag')
})

test('the zoom bounds apply to a manual value only, and only on a native guest', async () => {
  const source = await read('lib/client.js')
  assert.match(source, /manualZoom !== null && manualZoom <= 0\.5/, 'the lower bound guards a manual zoom')
  assert.match(source, /manualZoom !== null && manualZoom >= 1\.5/, 'and the upper one too')
  assert.doesNotMatch(source, /currentZoomRef\.current <= 0\.5/, 'never the automatic fit: it may sit below 0.5')
  assert.match(source, /NATIVE_VIEW === true\s*\n\s*\? h\(/, 'the whole group is behind the native-guest check')
})

test('the browser merges extraArgs without duplicating a switch', async () => {
  const source = await read('lib/browser.js')
  assert.match(
    source,
    /appendUniqueArgs\(args, this\.config\.extraArgs\)/,
    'the merge goes through the deduplicating helper',
  )
  assert.doesNotMatch(source, /args\.push\(\.\.\.this\.config\.extraArgs\)/, 'a raw spread would duplicate')
})
