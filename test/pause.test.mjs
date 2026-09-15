/**
 * Does a paused carousel stay paused across a page load?
 *
 * This runs the REAL lib/client.js — no model of it. The plugin is a lazy
 * CommonJS factory, so the file is evaluated against a stub `window` that captures
 * the factory, and `apply(ctx)` is called with a context it never uses. Everything
 * the client touches (document, localStorage, timers, fetch) is faked minimally
 * but honestly: the interval registry is the thing under test, and it is the
 * browser's own `setInterval`/`clearInterval` shape.
 *
 * The test is a state machine over two "page loads", because that is what the bug
 * was: within one load the pause button always worked, and what nobody could see
 * from inside the session was whether the next load remembered.
 *
 * Run: node test/pause.test.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'lib', 'client.js')
/** `--trace` prints every fetch and interval the client makes. */
const TRACE = process.argv.includes('--trace')

let checks = 0
let failures = 0
const ok = (m) => { checks++; console.log('  ok   ' + m) }
const fail = (m) => { failures++; console.log('  FAIL ' + m) }

// ── the fake browser ───────────────────────────────────────────────────────────

/** Every element ever created, so the test can find the pause button. */
let allNodes = []
/** Live intervals, by id. A non-empty set means the carousel is running. */
let intervals = new Map()
let intervalSeq = 0
let store = new Map()
let settingsOnServer = { enabled: true, intervalSeconds: 45, paused: false }
let fetchLog = []

function makeNode(tag) {
  const node = {
    tagName: String(tag).toUpperCase(),
    children: [],
    style: { setProperty() {}, removeProperty() {} },
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    attributes: {},
    listeners: {},
    textContent: '',
    className: '',
    id: '',
    title: '',
    parentNode: null,
    get firstChild() { return this.children[0] || null },
    get isConnected() { return true },
    appendChild(child) { this.children.push(child); child.parentNode = this; allNodes.push(child); return child },
    removeChild(child) { this.children = this.children.filter((c) => c !== child); return child },
    replaceChildren(...kids) { this.children = kids; for (const k of kids) { k.parentNode = this; allNodes.push(k) } },
    insertBefore(child) { this.children.unshift(child); child.parentNode = this; allNodes.push(child); return child },
    remove() { if (this.parentNode) this.parentNode.removeChild(this) },
    setAttribute(k, v) { this.attributes[k] = String(v) },
    getAttribute(k) { return this.attributes[k] ?? null },
    removeAttribute(k) { delete this.attributes[k] },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn) },
    removeEventListener(type, fn) {
      this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn)
    },
    dispatch(type, event) { for (const fn of this.listeners[type] || []) fn(event || { type, preventDefault() {}, stopPropagation() {} }) },
    /** The test's way of clicking: whatever the client registered, in order. */
    click() { this.dispatch('click', { type: 'click', preventDefault() {}, stopPropagation() {}, button: 0 }) },
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 100, bottom: 40, width: 100, height: 40, x: 0, y: 0 }),
    getContext: () => null,
    focus() {}, blur() {}, scrollIntoView() {},
    animate: () => ({ cancel() {}, finished: Promise.resolve() }),
  }
  Object.defineProperty(node, 'innerHTML', { get() { return '' }, set() { this.children = [] } })
  return node
}

function makeDocument() {
  const doc = {
    documentElement: makeNode('html'),
    head: makeNode('head'),
    body: makeNode('body'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: text }),
    getElementById: (id) => allNodes.find((n) => n.id === id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
    readyState: 'complete',
  }
  doc.documentElement.appendChild(doc.head)
  doc.documentElement.appendChild(doc.body)
  return doc
}

/**
 * The interval registry, which is the instrument this test measures with.
 *
 * A real timer is never scheduled: the question is only whether the client asked
 * for one, and a 45-second interval that actually fires would make the test slow
 * and flaky for no extra signal.
 */
const fakeSetInterval = (fn, ms) => {
  const id = ++intervalSeq
  intervals.set(id, { fn, ms })
  if (TRACE) console.log(`  [trace] setInterval ${ms}ms -> ${intervals.size} live`)
  return id
}
const fakeClearInterval = (id) => {
  const had = intervals.delete(id)
  if (TRACE) console.log(`  [trace] clearInterval ${had ? 'cleared' : 'no-op'} -> ${intervals.size} live`)
}

function makeWindow(doc) {
  const win = {
    innerWidth: 1528,
    innerHeight: 732,
    devicePixelRatio: 1.25,
    document: doc,
    location: { href: 'http://127.0.0.1:3080/', origin: 'http://127.0.0.1:3080' },
    navigator: { userAgent: 'node-test' },
    performance: { now: () => Date.now() },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (fn) => { setTimeout(() => fn(Date.now()), 0); return 1 },
    cancelAnimationFrame() {},
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    addEventListener() {}, removeEventListener() {},
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return [] } },
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
    IntersectionObserver: class { observe() {} disconnect() {} unobserve() {} },
    /**
     * An image that "loads" asynchronously, which is what the mount path waits on:
     * `preload()` resolves on the decode, and only then does the client paint and
     * start the carousel. A stub that never fires onload makes a perfectly good
     * client look like it never starts.
     */
    Image: class {
      constructor() {
        this.naturalWidth = 3000
        this.naturalHeight = 2000
        this.width = 3000
        this.height = 2000
        this.onload = null
        this.onerror = null
        this.decoding = 'async'
      }
      set src(value) {
        this._src = value
        setTimeout(() => { if (this.onload) this.onload() }, 0)
      }
      get src() { return this._src }
      decode() { return Promise.resolve() }
      addEventListener(type, fn) { if (type === 'load') this.onload = fn }
      removeEventListener() {}
    },
    fetch: (url, init) => {
      fetchLog.push({ url: String(url), body: init && init.body ? String(init.body) : null })
      if (TRACE) console.log('  [trace] fetch', String(url).replace('http://127.0.0.1:3080', ''), init && init.method ? init.method : 'GET', init && init.body ? init.body : '')
      if (String(url).includes('/settings.json')) {
        if (init && init.method === 'POST' && init.body) {
          try { Object.assign(settingsOnServer, JSON.parse(init.body)) } catch (err) { /* ignore */ }
        }
        if (TRACE) console.log('  [trace] settings ->', JSON.stringify(settingsOnServer))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, settings: { ...settingsOnServer }, defaults: { ...settingsOnServer } }) })
      }
      if (String(url).includes('/manifest.json')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({
            ok: true, count: 1, viewport: { width: 1528, height: 732 }, keepout: { left: 0.4, right: 0.7 }, clearance: 0.6667,
            items: [{
              file: 'a.jpg', width: 3000, height: 2000, scale: 0.509, offsetX: -300, offsetY: -100, side: 'left',
              subjectOnScreen: { lo: 0.2, hi: 0.6 }, subjectVertical: { top: 0, bottom: 1.2 },
              crop: { x: 0, y: 0, w: 3000, h: 2000 }, wastedZoom: 0.01, fillsViewport: true,
              faceOnScreen: { x: 0.3, y: 0.4 }, faceScreen: { left: 0.2, right: 0.4, top: 0.2, bottom: 0.5 },
              faceKpsScreen: [[0.25, 0.3], [0.35, 0.3], [0.3, 0.4], [0.27, 0.45], [0.33, 0.45]], score: 0.9,
            }],
          }),
        })
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) })
    },
  }
  return win
}

/** Evaluate the real client.js against a fresh fake window, return its plugin. */
function loadPlugin() {
  allNodes = []
  const doc = makeDocument()
  const win = makeWindow(doc)
  // The client reaches for some browser globals bare (`MutationObserver`,
  // `requestAnimationFrame`) rather than through `window`, so the sandbox itself
  // has to carry them, not just the window object.
  const sandbox = {
    window: win, document: doc, localStorage: win.localStorage, console,
    // Both spellings of the timer API are used in the client — `setInterval` via
    // the window and `clearInterval` bare — so BOTH the sandbox globals and the
    // window properties have to be the same instrumented pair. Wiring only one of
    // them makes the interval registry a one-way ratchet that reports the carousel
    // as always running.
    setTimeout, clearTimeout, setInterval: fakeSetInterval, clearInterval: fakeClearInterval,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    fetch: win.fetch, Image: win.Image, location: win.location, navigator: win.navigator,
    MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, IntersectionObserver: win.IntersectionObserver,
    getComputedStyle: win.getComputedStyle, matchMedia: win.matchMedia, performance: win.performance,
    Promise, Date, Math, JSON, Object, Array, String, Number, Boolean, Error, isNaN, parseFloat, parseInt,
  }
  sandbox.globalThis = sandbox
  sandbox.self = win
  const captured = []
  win.__ModuleLoader__ = { load: ({ id, factory }) => captured.push({ id, factory }) }
  const code = fs.readFileSync(CLIENT, 'utf8')
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox, { filename: CLIENT })
  if (captured.length !== 1) throw new Error(`expected one module registration, got ${captured.length}`)
  const module = captured[0].factory((name) => {
    if (name === 'react') return { createElement: () => null, useEffect() {}, useState: (v) => [v, () => {}] }
    return {}
  })
  return { plugin: module, doc, win }
}

/** Simulate one page load: mount the plugin and let its fetch promises settle. */
async function pageLoad() {
  // A real navigation destroys the old page's timers, so the registry has to be
  // emptied first — otherwise "is the carousel running" counts intervals belonging
  // to pages that no longer exist, and every assertion after the first load reads
  // the history of the whole test instead of the page in front of it.
  intervals = new Map()
  const { plugin, doc, win } = loadPlugin()
  // Anything the client throws asynchronously would otherwise be swallowed and
  // read as "the carousel did not start", which is the wrong diagnosis.
  const errors = []
  const onErr = (err) => errors.push(err)
  process.on('unhandledRejection', onErr)
  process.on('uncaughtException', onErr)
  try {
    plugin.apply({})
    // Settle the mount by BOUNDED WAITING, not by a fixed sleep: the sequence is
    // settings+manifest, then an image preload, then show+restartTimer, and how
    // many turns that takes is not something a test should encode. Waiting for
    // quiescence keeps the assertions measuring the client instead of the clock.
    const deadline = Date.now() + 2000
    let last = -1
    let stable = 0
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5))
      const now = fetchLog.length * 1000 + intervals.size
      if (now === last && fetchLog.some((f) => f.url.includes('/manifest.json'))) {
        if (++stable >= 3) break
      } else {
        stable = 0
        last = now
      }
    }
  } finally {
    process.off('unhandledRejection', onErr)
    process.off('uncaughtException', onErr)
  }
  if (errors.length) {
    for (const e of errors) console.log('  [async error]', e && (e.stack || e.message || e))
    lastErrors = errors
  }
  return { doc, win, plugin }
}
let lastErrors = []

/** Every dock button that reacts to a click, in creation order. */
const dockButtons = () => allNodes.filter((n) => n.tagName === 'BUTTON' && (n.listeners.click || []).length)

/**
 * The pause button, found by what it SAYS rather than by position.
 *
 * The dock's transport buttons are 上一张 / 暂停 / 下一张, and picking the wrong one
 * silently tests the wrong thing — the first attempt at this looked up "the button
 * with one click listener" and got 上一张.
 */
function findPauseButton() {
  return dockButtons().find((b) => /^(暂停|继续)$/.test(String(b.title || b.attributes.title || ''))) || null
}

const running = () => intervals.size > 0

// ── the test ───────────────────────────────────────────────────────────────────

console.log('=== pause survives a page load ===')
store = new Map()
settingsOnServer = { enabled: true, intervalSeconds: 45, paused: false }
fetchLog = []

// Load 1: nothing stored, so it plays — the bug was never about this direction.
const one = await pageLoad()
if (!running()) fail('a fresh session did not start the carousel')
else ok(`a fresh session starts the carousel (interval ${[...intervals.values()][0].ms}ms)`)

const pauseBtn = findPauseButton()
if (!pauseBtn) fail(`no 暂停 button among [${dockButtons().map((b) => b.title).join(', ')}] — the test cannot drive the UI`)
else {
  ok(`the dock was built and its pause button reads "${pauseBtn.title}"`)
  pauseBtn.click()
  if (running()) fail('clicking 暂停 left the interval running')
  else ok('clicking 暂停 stops the interval in this session')
  if (store.get('dsh-face-wallpaper.paused') !== 'true') fail(`localStorage did not record the pause (got ${JSON.stringify(store.get('dsh-face-wallpaper.paused'))})`)
  else ok('the browser copy records the pause')
  if (settingsOnServer.paused !== true) fail('the settings document was not told about the pause')
  else ok('the settings document records the pause')
  if (!/继续/.test(String(pauseBtn.title))) fail(`the button still reads "${pauseBtn.title}" after pausing`)
  else ok('the button offers 继续 once paused')
}

// Load 2: the SAME storage and settings, a new page — the actual bug.
const two = await pageLoad()
if (running()) fail('a reload started playing again even though the last session was paused')
else ok('a reload comes up paused, as the last session left it')
{
  const b = findPauseButton()
  if (!b) fail('a paused reload built no pause button')
  else if (!/继续/.test(String(b.title))) fail(`a paused reload shows "${b.title}", which offers the wrong action`)
  else ok('a paused reload shows 继续, so the button and the interval agree')
}

// Load 3: unpausing must stick the same way, or the fix is a one-way latch.
const three = await pageLoad()
const btn3 = findPauseButton()
if (!btn3) fail('no pause button on the third load')
else {
  btn3.click()
  if (!running()) fail('clicking 继续 did not start the carousel')
  else ok('clicking 继续 resumes in this session')
  if (store.get('dsh-face-wallpaper.paused') !== 'false') fail('the browser copy did not record the resume')
  else ok('the browser copy records the resume')
  if (settingsOnServer.paused !== false) fail('the settings document still says paused after a resume')
  else ok('the settings document records the resume')
}
const four = await pageLoad()
if (!running()) fail('a reload stayed paused after the user resumed')
else ok('a reload after 继续 plays again')

// The settings document alone must be enough: put BOTH copies into the paused
// state, then clear the browser copy, and the next load has to obey the document —
// that is the path a cleared cache, a private window or another browser takes.
if (findPauseButton()) findPauseButton().click()
store.delete('dsh-face-wallpaper.paused')
if (settingsOnServer.paused !== true) fail(`could not set up the settings-only case (document says paused=${settingsOnServer.paused})`)
const five = await pageLoad()
if (running()) fail('a load with only the settings copy left did not stay paused')
else ok('the settings document alone keeps it paused (cleared cache / other browser)')
{
  const b = findPauseButton()
  if (!b) fail('the settings-only load built no pause button')
  else if (!/继续/.test(String(b.title))) fail(`the settings-only load shows "${b.title}" instead of 继续`)
  else ok('the settings-only load draws 继续, matching the document')
}

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'}  (${checks} assertions passed)`)
process.exit(failures === 0 ? 0 : 1)
