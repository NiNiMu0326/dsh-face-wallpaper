/**
 * The switch path: what the client paints, and when.
 *
 * `pause.test.mjs` runs the real client against a fake browser and asks whether
 * the carousel comes back paused. This asks the same fake browser four different
 * questions, all of them about the moment a wallpaper changes — the part of the
 * client with no coverage until now, and the part where three of the four defects
 * found in review lived. Each block below is a bug that was reproduced here
 * before it was fixed, so a regression fails loudly rather than visually.
 *
 *   1. A photo is painted only once its pixels are decoded. Painting first names
 *      bytes that have not arrived, and a background layer with no bytes shows
 *      what is UNDER it — the veils over the theme colour, i.e. a black window
 *      for as long as the fetch and the decode take.
 *   2. A slow manifest reply cannot overwrite a newer one.
 *   3. Two settings changed inside the write debounce both reach the document.
 *   4. The wallpaper's own per-frame repaint does not re-enter the theme observer.
 *
 * Run: node test/switch.test.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'lib', 'client.js')

let checks = 0
let failures = 0
const ok = (m) => { checks++; console.log('  ok   ' + m) }
const fail = (m) => { failures++; console.log('  FAIL ' + m) }

// ── the fake browser ───────────────────────────────────────────────────────────
let allNodes = []
let store = new Map()
let fetchLog = []
let posts = []
/** url basename -> the <img> whose load the test decides when to fire. */
let heldImages = new Map()
let autoLoad = new Set()
/** A held /manifest.json reply, so a slow one can be made to land late. */
let manifestGate = null
let manifestItems = []
let settingsOnServer = {}
let computedStyleCalls = 0
let tokenStyleWrites = 0
let observerQueued = 0

const DEFAULTS = {
  enabled: true, intervalSeconds: 45, order: 'name', paused: false,
  panelOpacity: 0.35, cardOpacity: 0.8, wallpaperOpacity: 1, dim: 0.25,
  accent: '', current: '', textOverrides: {}, dockPose: { edge: 'right', along: 0.5 },
  inkMode: 'auto', frameOverrides: {},
}

function makeStyle(owner) {
  const props = {}
  const touch = () => { if (owner) owner._notifyAttr('style') }
  return {
    props,
    setProperty(k, v) { props[k] = String(v); touch() },
    removeProperty(k) { delete props[k]; touch() },
    getPropertyValue(k) { return props[k] || '' },
  }
}

function makeNode(tag) {
  const node = {
    tagName: String(tag).toUpperCase(),
    children: [],
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    attributes: {},
    listeners: {},
    _text: '',
    _observers: [],
    className: '', id: '', title: '', value: '',
    parentNode: null,
    clientWidth: 226,
    get firstChild() { return this.children[0] || null },
    get isConnected() { return true },
    _notifyAttr(name) {
      for (const rec of this._observers) {
        if (!rec.opts.attributes) continue
        if (rec.opts.attributeFilter && !rec.opts.attributeFilter.includes(name)) continue
        if (rec.queued) continue
        rec.queued = true
        observerQueued++
        queueMicrotask(() => { rec.queued = false; rec.cb([{ type: 'attributes', attributeName: name, target: this }]) })
      }
    },
    appendChild(c) { this.children.push(c); c.parentNode = this; allNodes.push(c); return c },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); return c },
    replaceChildren(...kids) { this.children = kids; for (const k of kids) { k.parentNode = this; allNodes.push(k) } },
    insertBefore(c) { this.children.unshift(c); c.parentNode = this; allNodes.push(c); return c },
    remove() { if (this.parentNode) this.parentNode.removeChild(this) },
    setAttribute(k, v) { this.attributes[k] = String(v); this._notifyAttr(k) },
    getAttribute(k) { return this.attributes[k] ?? null },
    removeAttribute(k) { delete this.attributes[k]; this._notifyAttr(k) },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn) },
    removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn) },
    dispatch(t, e) { for (const fn of this.listeners[t] || []) fn(e || { type: t, preventDefault() {}, stopPropagation() {} }) },
    click() { this.dispatch('click', { type: 'click', preventDefault() {}, stopPropagation() {}, button: 0 }) },
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 22, bottom: 96, width: 22, height: 96, x: 0, y: 0 }),
    getContext: () => null,
    focus() {}, blur() {}, scrollIntoView() {},
  }
  Object.defineProperty(node, 'innerHTML', { get() { return '' }, set() { this.children = [] } })
  Object.defineProperty(node, 'textContent', {
    get() { return this._text },
    set(v) { if (String(this.id).includes('tokens')) tokenStyleWrites++; this._text = v },
  })
  node.style = makeStyle(node)
  return node
}

function makeDocument() {
  const doc = {
    documentElement: makeNode('html'),
    head: makeNode('head'),
    body: makeNode('body'),
    activeElement: null,
    createElement: (t) => makeNode(t),
    createElementNS: (_n, t) => makeNode(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: t }),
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

/** One manifest entry, framed the way the host would frame it. */
function item(file, extra = {}) {
  return Object.assign({
    file,
    width: 3000, height: 2000, scale: 0.52, offsetX: -20, offsetY: -10,
    subjectOnScreen: { lo: 0.2, hi: 0.6 }, subjectVertical: { top: 0, bottom: 1.2 },
    faceScreen: { left: 0.2, right: 0.4, top: 0.2, bottom: 0.5 },
    faceKpsScreen: [[0.25, 0.3], [0.35, 0.3], [0.3, 0.4], [0.27, 0.45], [0.33, 0.45]],
  }, extra)
}

/**
 * The manifest body, including the per-mode `pools` the host used to send.
 *
 * `pools` is still here on purpose even though nothing reads it any more. It is
 * what the host REALLY served: counted once, when the manifest was built. A fake
 * that omitted it would let a client that reads it fall back to a live count and
 * pass — which is exactly how block 7 first passed against the bug it exists for.
 * A fixture has to be as wrong as production was, or it tests the wrong thing.
 */
function manifestBody(items) {
  return {
    ok: true, count: items.length, viewport: { width: 1528, height: 732 },
    keepout: { left: 0.4, right: 0.7 }, clearance: 0.6667,
    toneThreshold: 0.5,
    pools: { auto: items.length, dark: 0, light: 0 },
    items,
  }
}

function makeWindow(doc) {
  return {
    innerWidth: 1528,
    innerHeight: 732,
    devicePixelRatio: 1.25,
    document: doc,
    location: { href: 'http://127.0.0.1:3080/', origin: 'http://127.0.0.1:3080' },
    navigator: { userAgent: 'node-test' },
    /** Declared so CAN_CROSS_FADE says yes and the real dissolve runs. */
    CSS: { supports: () => true },
    performance: { now: () => Date.now() },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    },
    getComputedStyle: (el) => {
      computedStyleCalls++
      const tokens = {
        '--dsw-alias-bg-base': '#151517',
        '--dsw-alias-label-primary': '#e6e6e6',
        '--dsw-alias-label-secondary': '#a1a1aa',
        '--dsw-alias-border-l1': 'rgba(255,255,255,0.06)',
        '--dsw-alias-bg-layer-1': '#1e1e21',
      }
      return {
        getPropertyValue: (k) => {
          const inline = el && el.style && el.style.props ? el.style.props[k] : undefined
          return inline !== undefined ? String(inline) : (tokens[k] || '')
        },
        backgroundColor: 'rgb(21,21,23)',
      }
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (fn) => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    windowListeners: {},
    addEventListener(t, fn) { (this.windowListeners[t] = this.windowListeners[t] || []).push(fn) },
    removeEventListener(t, fn) { this.windowListeners[t] = (this.windowListeners[t] || []).filter((f) => f !== fn) },
    dispatchWindow(t, e) { for (const fn of (this.windowListeners[t] || []).slice()) fn(e || { type: t }) },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.recs = [] }
      observe(node, opts) { const r = { cb: this.cb, opts: opts || {}, queued: false }; this.recs.push({ node, r }); node._observers.push(r) }
      disconnect() { for (const { node, r } of this.recs) node._observers = node._observers.filter((x) => x !== r) }
      takeRecords() { return [] }
    },
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
    IntersectionObserver: class { observe() {} disconnect() {} unobserve() {} },
    /** An <img> whose onload fires when the test says so, or at once if autoLoad. */
    Image: class {
      constructor() {
        this.naturalWidth = 3000
        this.naturalHeight = 2000
        this.onload = null
        this.onerror = null
        this.decoding = 'async'
        this._src = ''
      }
      set src(v) {
        this._src = v
        const name = v.split('/').pop()
        if (autoLoad.has(name)) setTimeout(() => this.onload && this.onload(), 0)
        else heldImages.set(name, this)
      }
      get src() { return this._src }
      decode() { return Promise.resolve() }
      addEventListener(t, fn) { if (t === 'load') this.onload = fn }
      removeEventListener() {}
    },
    fetch: (url, init) => {
      const u = String(url)
      fetchLog.push({ url: u, method: (init && init.method) || 'GET' })
      if (u.includes('/settings.json')) {
        if (init && init.method === 'POST' && init.body) {
          const body = JSON.parse(init.body)
          posts.push(body)
          Object.assign(settingsOnServer, body)
        }
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve({ ok: true, settings: { ...settingsOnServer }, defaults: { ...DEFAULTS } }),
        })
      }
      if (u.includes('/manifest.json')) {
        if (manifestGate) { const gate = manifestGate; manifestGate = null; return gate.promise }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(manifestBody(manifestItems.map((i) => ({ ...i })))) })
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) })
    },
  }
}

function loadPlugin() {
  allNodes = []
  const doc = makeDocument()
  const win = makeWindow(doc)
  const sandbox = {
    window: win, document: doc, localStorage: win.localStorage, console,
    setTimeout, clearTimeout, setInterval: win.setInterval, clearInterval: win.clearInterval,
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
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(CLIENT, 'utf8'), sandbox, { filename: CLIENT })
  if (captured.length !== 1) throw new Error(`expected one module registration, got ${captured.length}`)
  return { plugin: captured[0].factory(() => ({})), doc, win }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Every photo named in the body's background stack, in paint order. */
const painted = (doc) => ((doc.body.style.getPropertyValue('background-image') || '').match(/image\/([^"')]+)/g) || [])
  .map((s) => s.slice(6))
const ranges = () => allNodes.filter((n) => n.tagName === 'INPUT' && n.attributes.type === 'range')
const buttonByText = (t) => allNodes.find((n) => n.tagName === 'BUTTON' && n.textContent === t)
const jumpBox = () => allNodes.find((n) => n.tagName === 'INPUT' && n.attributes.type === 'number' && n.className === 'dshwxy-jump')

/**
 * A dock control by its row label, rather than by the button's own text.
 *
 * The mode buttons carry their pool counts, so their text is "深色 · 3" and
 * looking them up by label would depend on the count — which is one of the things
 * under test. The row label is stable.
 */
function rowControl(label) {
  const lab = allNodes.find((n) => n.tagName === 'LABEL' && n.textContent === label)
  if (!lab || !lab.parentNode) return []
  const ctl = lab.parentNode.children.find((c) => c && String(c.className).includes('dshwxy-dock-ctl'))
  return ctl ? ctl.children.filter(Boolean) : []
}
const modeButton = (which) => rowControl('壁纸明暗')[0]
  && rowControl('壁纸明暗')[0].children.find((b) => String(b.textContent).split(' ')[0] === which)
const inkButton = (which) => rowControl('文字颜色')[0]
  && rowControl('文字颜色')[0].children.find((b) => b.textContent === which)

/**
 * How many photos the round holds, read off the dock's own count.
 *
 * NOT off the jump box's `max`: `el()` sets that as a PROPERTY, and this fake DOM
 * has no attribute reflection, so `max` reads back undefined where a browser would
 * answer. Asserting on it silently tested nothing. The count span is a real
 * `textContent` write, so it is the honest read-out.
 */
function roundSize() {
  const el = allNodes.find((n) => String(n.className).includes('dshwxy-dock-count'))
  const m = el && /·\s*第\s*(\d+)\s*张/.test(el.textContent) ? el.textContent.match(/(\d+)\s*张/) : null
  return m ? Number(m[1]) : null
}

function reset({ items, auto, server }) {
  store = new Map()
  fetchLog = []
  posts = []
  heldImages = new Map()
  autoLoad = new Set(auto || [])
  manifestGate = null
  manifestItems = items
  settingsOnServer = { ...DEFAULTS, ...(server || {}) }
  computedStyleCalls = 0
  tokenStyleWrites = 0
  observerQueued = 0
}

/** Mount the plugin and let the settings + manifest + first decode settle. */
async function mount() {
  const errors = []
  const onErr = (e) => errors.push(e)
  process.on('unhandledRejection', onErr)
  process.on('uncaughtException', onErr)
  const { plugin, doc, win } = loadPlugin()
  try {
    plugin.apply({})
    await sleep(80)
  } finally {
    process.on('unhandledRejection', onErr)
    process.on('uncaughtException', onErr)
  }
  for (const e of errors) console.log('  [async error]', e && (e.stack || e.message || e))
  return { doc, win, errors }
}

// ── 1. decoded before painted ──────────────────────────────────────────────────
console.log('\n=== 1. a photo is painted only once its pixels are decoded ===')
{
  reset({ items: [item('a.jpg'), item('b.jpg'), item('c.jpg')], auto: ['a.jpg', 'b.jpg', 'c.jpg'] })
  // The first photo loads; b.jpg is held so the jump below lands on an undecoded one.
  autoLoad = new Set(['a.jpg'])
  const { doc } = await mount()
  if (!painted(doc).includes('a.jpg')) fail('the first photo never painted; cannot test the jump')
  else {
    ok('the page opens on a photo that was decoded first')
    const jump = jumpBox()
    jump.value = '2'
    jump.dispatch('change', { type: 'change' })
    await sleep(30)
    const during = painted(doc)
    if (during.includes('b.jpg')) fail('b.jpg was named in the background stack while its decode was still pending')
    else ok('the window keeps the current photo while the next one is fetched and decoded')

    // Release it: the switch must then complete on its own.
    const img = heldImages.get('b.jpg')
    heldImages.delete('b.jpg')
    if (img && img.onload) img.onload()
    await sleep(60)
    const after = painted(doc)
    if (after.includes('b.jpg')) ok('the switch completes as soon as the pixels arrive')
    else fail('the switch never completed after the decode resolved: ' + JSON.stringify(after))
  }
}

// ── 2. a stale manifest reply ──────────────────────────────────────────────────
console.log('\n=== 2. a stale manifest reply cannot overwrite a newer one ===')
{
  reset({ items: [item('a.jpg')], auto: ['a.jpg', 'y.jpg', 'z.jpg'] })
  const { doc } = await mount()
  const reload = buttonByText('重新载入清单')
  if (!reload) fail('no 重新载入清单 button — cannot test the reload race')
  else {
    // First reload: hold its reply open.
    let release
    manifestGate = { promise: new Promise((res) => { release = res }) }
    reload.click()
    await sleep(30)

    // Second reload: answer at once, with a different photo.
    manifestItems = [item('z.jpg')]
    reload.click()
    await sleep(80)
    const fresh = painted(doc).slice()

    // Now the first reply finally lands, carrying the older set.
    release({ ok: true, status: 200, json: () => Promise.resolve(manifestBody([item('y.jpg')])) })
    await sleep(120)
    const final = painted(doc).slice()

    if (!fresh.includes('z.jpg')) fail('the newer manifest never took effect; the probe is inconclusive')
    else if (final.includes('y.jpg')) fail('the late reply overwrote the newer one — the window is framing the stale manifest')
    else ok('the newer manifest survived a late reply from an older request')
  }
}

// ── 3. two settings inside the write debounce ──────────────────────────────────
console.log('\n=== 3. two settings changed inside the write debounce both persist ===')
{
  reset({ items: [item('a.jpg')], auto: ['a.jpg'] })
  const { doc } = await mount()
  const rs = ranges()
  if (rs.length < 5) fail('expected five sliders in the dock, found ' + rs.length)
  else {
    // dockSlider() creates them in this order.
    const dim = rs[3]
    const interval = rs[4]
    dim.value = '60'
    dim.dispatch('input', { type: 'input' })
    interval.value = '30'
    interval.dispatch('input', { type: 'input' })
    await sleep(400)

    const sent = posts.filter((p) => 'dim' in p || 'intervalSeconds' in p)
    if (sent.length === 1 && 'dim' in sent[0] && 'intervalSeconds' in sent[0]) {
      ok('both keys went out in one request: ' + JSON.stringify(sent[0]))
    } else {
      fail('the debounce did not coalesce both keys; POSTed ' + JSON.stringify(sent))
    }
    if (Number(dim.value) === 60) ok('the slider still reads what the user set')
    else fail('the slider snapped back to ' + dim.value + ' when the reply landed')
    if (settingsOnServer.dim === 0.6) ok('the settings document holds the new value')
    else fail('the document holds dim=' + settingsOnServer.dim)
    void doc
  }
}

// ── 4. the wallpaper's own repaint vs the theme observer ───────────────────────
console.log('\n=== 4. the wallpaper repaint does not re-enter the theme observer ===')
{
  reset({ items: [item('a.jpg'), item('b.jpg')], auto: ['a.jpg', 'b.jpg'], server: { panelOpacity: 0, cardOpacity: 0 } })
  const { doc } = await mount()
  await sleep(30)
  const before = { css: computedStyleCalls, writes: tokenStyleWrites }
  const jump = jumpBox()
  jump.value = '2'
  jump.dispatch('change', { type: 'change' })
  await sleep(700)   // past FADE_MS, the guard timer and the preload idle

  const rebuilds = tokenStyleWrites - before.writes
  const reads = computedStyleCalls - before.css
  console.log(`    token-table rebuilds during one dissolve : ${rebuilds}`)
  console.log(`    getComputedStyle calls                  : ${reads}`)
  // Each frame of the dissolve writes body.style; if the observer watched `style`
  // on <body> this was ~2 x the frame count, and every rebuild invalidates style
  // for the whole document.
  if (rebuilds <= 2) ok('the dissolve does not rebuild the token table per frame')
  else fail(`one dissolve rebuilt the token table ${rebuilds} times`)
  void doc
}

// ── 5. the dark / light modes as a filter ──────────────────────────────────────
console.log('\n=== 5. 深色 and 浅色 filter the round, and only the round ===')
{
  // Tones are LUMINANCE: 0.1 is a dark photo (white ink), 0.9 a bright one. At the
  // default dim of 0.25 the threshold puts 0.6 on the white side too, so the dark
  // pool here is {dark, mid} and the light pool is {bright}. Both are MEASURED, so
  // the pool sizes are exact and the jump box's max is a direct read-out of them.
  // A photo with no tone yet is deliberately absent — block 5b covers that.
  const items = [
    item('dark.jpg', { tone: 0.1 }),
    item('mid.jpg', { tone: 0.6 }),
    item('bright.jpg', { tone: 0.9 }),
  ]
  reset({ items, auto: items.map((i) => i.file) })
  const { doc } = await mount()

  const modeButtons = rowControl('壁纸明暗')[0] ? rowControl('壁纸明暗')[0].children : []
  if (modeButtons.length !== 3) fail(`expected three mode buttons, found ${modeButtons.length}`)
  else {
    ok('the dock has a 壁纸明暗 row with three buttons')
    const shown = modeButtons.map((b) => String(b.textContent).split(' ')[0]).join('/')
    if (shown === '正常/深色/浅色') ok('they are 正常 / 深色 / 浅色')
    else fail('unexpected mode buttons: ' + shown)
  }
  if (roundSize() === 3) ok('正常 keeps all three photos in the round')
  else fail('正常 round size should be 3, the dock says ' + roundSize())

  /** Step the round with the jump box, since the interval is 45s. */
  const step = async (n) => {
    const jump = jumpBox()
    jump.value = String(n)
    jump.dispatch('change', { type: 'change' })
    await sleep(40)
    const now = painted(doc)
    return now.length ? now[now.length - 1] : null
  }

  // ── 深色 ──
  const darkBtn = modeButton('深色')
  if (!darkBtn) fail('no 深色 button')
  else {
    darkBtn.click()
    await sleep(60)
    if (roundSize() === 2) ok('深色 narrows the round to the two photos that want white ink')
    else fail('深色 round size should be 2, the dock says ' + roundSize())

    const seen = []
    for (let k = 1; k <= 2; k++) seen.push(await step(k))
    if (!seen.includes('bright.jpg')) ok('深色 never shows the photo that wants black ink')
    else fail('深色 painted bright.jpg: ' + JSON.stringify(seen))
    if (seen.includes('dark.jpg') || seen.includes('mid.jpg')) ok('深色 shows the photos it kept')
    else fail('深色 showed none of its pool: ' + JSON.stringify(seen))

    // Wrapping stays inside the pool: stepping past the end must not escape it.
    const wrapped = await step(3)
    if (wrapped !== 'bright.jpg') ok('past the end of the round it wraps inside the pool, still never showing bright.jpg')
    else fail('the walk escaped the pool: ' + wrapped)
  }

  // ── 浅色 ──
  const lightBtn = modeButton('浅色')
  if (!lightBtn) fail('no 浅色 button')
  else {
    lightBtn.click()
    await sleep(60)
    if (roundSize() === 1) ok('浅色 narrows the round to the one photo that wants black ink')
    else fail('浅色 round size should be 1, the dock says ' + roundSize())
    const first = await step(1)
    if (first === 'bright.jpg') ok('浅色 shows the bright photo')
    else fail('浅色 should be showing bright.jpg, it is showing ' + first)
    if ((await step(1)) === 'bright.jpg') ok('and a one-photo round stays on it rather than leaving the pool')
    else fail('the one-photo round left the pool')

    modeButton('正常').click()
    await sleep(60)
    if (roundSize() === 3) ok('正常 restores the whole library')
    else fail('正常 did not restore the round: the dock says ' + roundSize())
  }

  // ── what the per-photo row shows while nothing is pinned ──
  const auto = inkButton('自动')
  if (auto && auto.dataset.active === 'true' && auto.dataset.implied === 'false') {
    ok('自动 is filled in when nothing is pinned — it is a faithful answer to "what did you pin"')
  } else fail('自动 should read as chosen-but-not-pinned: ' + JSON.stringify(auto && auto.dataset))
  // The ink actually in force has to be visible without opening anything, and it
  // was the mode rather than the user that put it there — so it is marked as
  // implied, on exactly one button, whichever that is. Asserting WHICH button
  // would make this a test of whichever photo the fixture happens to show.
  const implied = ['自动', '黑字', '白字'].filter((t) => {
    const b = inkButton(t)
    return b && b.dataset.implied === 'true'
  })
  if (implied.length === 1 && implied[0] !== '自动') {
    ok('exactly one ink button is marked as implied (' + implied[0] + '), and it is not 自动')
  } else fail('expected exactly one non-自动 implied button, got ' + JSON.stringify(implied))
}

// ── 6. a pin outranks the mode, and moves the photo with it ────────────────────
console.log('\n=== 6. a pinned photo is never filtered out from under the user ===')
{
  const items = [
    item('dark.jpg', { tone: 0.1 }),
    item('bright.jpg', { tone: 0.9 }),
  ]
  // The user pinned the BRIGHT photo to white ink. Under 深色 it must still show,
  // because pinning it is the strongest statement available about that photo.
  reset({ items, auto: items.map((i) => i.file), server: { inkMode: 'dark', textOverrides: { 'bright.jpg': 'white' } } })
  const { doc } = await mount()
  await sleep(40)

  let sawBright = false
  for (let k = 1; k <= 3; k++) {
    const jump = jumpBox()
    jump.value = String(k)
    jump.dispatch('change', { type: 'change' })
    await sleep(40)
    if (painted(doc).includes('bright.jpg')) sawBright = true
  }
  if (sawBright) ok('a bright photo pinned to white ink still appears under 深色')
  else fail('the pin did not keep the photo in the 深色 round')

  const white = inkButton('白字')
  if (white && white.dataset.active === 'true') ok('and the 白字 button is the one shown as chosen')
  else fail('the pinned value should be the active button: ' + JSON.stringify(white && white.dataset))
}

// ── 5b. a photo the pass has not reached yet, and the dim slider ───────────────
console.log('\n=== 5b. an unmeasured photo is in every pool; the dim slider moves photos ===')
{
  const items = [
    item('dark.jpg', { tone: 0.1 }),
    item('bright.jpg', { tone: 0.9 }),
    item('unmeasured.jpg', { tone: null }),
  ]
  reset({ items, auto: items.map((i) => i.file), server: { inkMode: 'dark' } })
  const { doc } = await mount()
  await sleep(60)

  // At dim 0.25 the bright photo wants black ink, so 深色 is {dark, unmeasured} —
  // two, not three. The unmeasured one is kept because a mode must not be able to
  // hide a photo it has never measured; that is the whole point of this block.
  if (roundSize() === 2) ok('深色 holds the dark photo and the unmeasured one, and not the bright one')
  else fail('深色 should hold two photos, the dock says ' + roundSize())
  const paintedNow = painted(doc)
  if (paintedNow.includes('dark.jpg') || paintedNow.includes('unmeasured.jpg')) ok('and it is showing one of them')
  else fail('深色 is showing something outside its pool: ' + JSON.stringify(paintedNow))

  const label = allNodes.find((n) => n.tagName === 'LABEL' && n.textContent === '压暗遮罩')
  const dimRange = label && label.parentNode.children
    .find((c) => String(c.className).includes('dshwxy-dock-ctl'))
    .children.find((c) => c.tagName === 'INPUT' && c.attributes.type === 'range')
  if (!dimRange) fail('no 压暗遮罩 slider')
  else {
    const drag = async (percent) => {
      dimRange.value = String(percent)
      dimRange.dispatch('input', { type: 'input' })
      dimRange.dispatch('change', { type: 'change' })
      // Past the write debounce, so the document — and the manifest the pools are
      // counted from — has caught up with the drag.
      await sleep(260)
    }

    // The veil is part of the ink decision, so pushing it far enough turns every
    // photo white-ink and 深色 becomes the whole library again.
    await drag(60)
    if (roundSize() === 3) ok('releasing 压暗 at 60% re-derives the pool: every photo is white-ink by then')
    else fail('after the dim release at 60% the round should be all three, the dock says ' + roundSize())
    if (dimRange.value === '60') ok('and the slider kept the value the user released it at')
    else fail('the slider snapped back to ' + dimRange.value)

    // …and back: at dim 0 the bright photo wants black ink again and leaves.
    await drag(0)
    if (roundSize() === 2) ok('and back at 0 the bright photo is out of 深色 again')
    else fail('back at dim 0 the round should be two, the dock says ' + roundSize())
  }
}

// ── 7. pinning a photo moves the counts, in the same click ─────────────────────
console.log('\n=== 7. pinning a photo to the other ink moves 深色/浅色 on the spot ===')
{
  const items = [
    item('dark1.jpg', { tone: 0.1 }),
    item('dark2.jpg', { tone: 0.2 }),
    item('bright.jpg', { tone: 0.9 }),
  ]
  reset({ items, auto: items.map((i) => i.file) })
  const { doc } = await mount()
  await sleep(60)

  const countOf = (which) => {
    const b = modeButton(which)
    const m = b && String(b.textContent).match(/(\d+)/)
    return m ? Number(m[1]) : null
  }
  if (countOf('深色') === 2 && countOf('浅色') === 1) ok('at dim 0.25 the buttons read 深色 2 / 浅色 1')
  else fail(`expected 深色 2 / 浅色 1, got 深色 ${countOf('深色')} / 浅色 ${countOf('浅色')}`)

  // The pin applies to the photo ON SCREEN, so bring the bright one up first.
  const jump = jumpBox()
  jump.value = '3'
  jump.dispatch('change', { type: 'change' })
  await sleep(60)
  if (painted(doc).includes('bright.jpg')) ok('the bright photo is on screen')
  else fail('could not bring the bright photo on screen: ' + JSON.stringify(painted(doc)))

  // ── the reported bug: pin it to the other ink and the number must move now ──
  const whiteBtn = inkButton('白字')
  if (!whiteBtn) fail('no 白字 button')
  else {
    whiteBtn.click()
    await sleep(40)
    if (countOf('深色') === 3) ok('pressing 白字 moves 深色 from 2 to 3 immediately, with no reload')
    else fail(`after pinning to 白字, 深色 should read 3, it reads ${countOf('深色')}`)
    if (countOf('浅色') === 0) ok('and 浅色 drops to 0')
    else fail(`浅色 should read 0, it reads ${countOf('浅色')}`)
  }

  // …and back, so the count is not a one-way ratchet.
  const blackBtn = inkButton('黑字')
  if (!blackBtn) fail('no 黑字 button')
  else {
    blackBtn.click()
    await sleep(40)
    if (countOf('深色') === 2 && countOf('浅色') === 1) ok('pressing 黑字 puts them back to 2 and 1')
    else fail(`after 黑字, expected 深色 2 / 浅色 1, got 深色 ${countOf('深色')} / 浅色 ${countOf('浅色')}`)
  }

  // 自动 drops the pin, so the counts return to what the measurements say.
  const autoBtn = inkButton('自动')
  if (autoBtn) {
    autoBtn.click()
    await sleep(40)
    if (countOf('深色') === 2 && countOf('浅色') === 1) ok('and 自动 removes the pin, leaving the measured split')
    else fail(`after 自动, expected 深色 2 / 浅色 1, got 深色 ${countOf('深色')} / 浅色 ${countOf('浅色')}`)
  }

  // They describe the LIBRARY, not the photo on screen.
  const jump2 = jumpBox()
  jump2.value = '1'
  jump2.dispatch('change', { type: 'change' })
  await sleep(60)
  if (countOf('深色') === 2 && countOf('浅色') === 1) ok('the counts do not move with the carousel — they are the library\'s')
  else fail('the counts moved with the carousel: ' + countOf('深色') + '/' + countOf('浅色'))
}

// ── 8. the four named walks ────────────────────────────────────────────────────
console.log('\n=== 8. 顺序/倒序 × 名称/时间 ===')
{
  // The mtimes are deliberately neither in manifest order nor in file-name order,
  // so a walk that fell back to the manifest would fail the 时间 assertions.
  const items = [
    item('a.jpg', { mtime: 300 }),
    item('b.jpg', { mtime: 100 }),
    item('c.jpg', { mtime: 200 }),
  ]
  reset({ items, auto: items.map((i) => i.file) })
  const { doc } = await mount()
  await sleep(40)

  /** Paint slot `n` of the round and return the photo on screen. */
  const at = async (n) => {
    const jump = jumpBox()
    jump.value = String(n)
    jump.dispatch('change', { type: 'change' })
    await sleep(40)
    const now = painted(doc)
    return now.length ? now[now.length - 1] : null
  }
  const walk = async () => [await at(1), await at(2), await at(3)]

  const select = rowControl('顺序')[0]
  const labels = select ? select.children.map((o) => o.textContent).join('/') : ''
  if (labels === '随机/顺序-名称/倒序-名称/顺序-时间/倒序-时间') {
    ok('the 顺序 dropdown offers 随机 + 名称/时间 × 顺序/倒序')
  } else fail('unexpected 顺序 options: ' + JSON.stringify(labels))

  const choose = async (value) => {
    select.value = value
    select.dispatch('change', { type: 'change' })
    await sleep(40)
  }

  await choose('name')
  if ((await walk()).join(',') === 'a.jpg,b.jpg,c.jpg') ok('顺序-名称 walks the manifest as it is served')
  else fail('顺序-名称 should be a,b,c; got ' + (await walk()).join(','))

  await choose('name-reverse')
  if ((await walk()).join(',') === 'c.jpg,b.jpg,a.jpg') ok('倒序-名称 is the same walk from the far end')
  else fail('倒序-名称 should be c,b,a; got ' + (await walk()).join(','))

  await choose('time')
  if ((await walk()).join(',') === 'b.jpg,c.jpg,a.jpg') ok('顺序-时间 walks mtime ascending, whatever the name says')
  else fail('顺序-时间 should be b(100),c(200),a(300); got ' + (await walk()).join(','))

  await choose('time-reverse')
  if ((await walk()).join(',') === 'a.jpg,c.jpg,b.jpg') ok('倒序-时间 is the exact reverse of 顺序-时间')
  else fail('倒序-时间 should be a,c,b; got ' + (await walk()).join(','))
}

// ── 9. the host may hand back a screen-sized copy ─────────────────────────────
console.log('\n=== 9. an entry with src is painted from that URL ===')
{
  // The host's display copy: same photo, already cropped and sized for the
  // window. The client's only job is to paint the URL it was given and keep its
  // own maths — the geometry beside it is the copy's, per the manifest.
  const copy = '/dsh-face-wallpaper/image/copy.jpg?c=1536x730@1.25'
  const items = [item('copy.jpg', { src: copy }), item('plain.jpg')]
  reset({ items, auto: ['copy.jpg?c=1536x730@1.25', 'plain.jpg'] })
  const { doc } = await mount()
  await sleep(60)
  const now = painted(doc)
  if (now.some((name) => name.includes('copy.jpg?c=1536x730@1.25'))) ok('the display copy URL is what the window paints')
  else fail('src was ignored; the window painted ' + JSON.stringify(now))

  // 2 is the entry with no src: an older host, or a photo already screen-sized.
  const jump = jumpBox()
  jump.value = '2'
  jump.dispatch('change', { type: 'change' })
  await sleep(60)
  if (painted(doc).includes('plain.jpg')) ok('an entry without src still paints from /image/<file>')
  else fail('the plain entry painted ' + JSON.stringify(painted(doc)))
}

// ── 10. 随机 is a jump on the stable list, not a pre-dealt round ───────────────
console.log('\n=== 10. 随机 keeps the list stable and never repeats the photo on screen ===')
{
  /** The number the dock shows, read off its own count text. */
  const position = () => {
    const el = allNodes.find((n) => String(n.className).includes('dshwxy-dock-count'))
    const m = el && /第\s*(\d+)\s*张/.exec(el.textContent)
    return m ? Number(m[1]) : null
  }
  const nextButton = () => allNodes.find((n) => n.tagName === 'BUTTON' && n.attributes.title === '下一张')
  const photos = ['a.jpg', 'b.jpg', 'c.jpg']

  // The reported bug: picking 随机 moved the number twice. 随机 must keep the
  // same name-ordered list as 顺序-名称 — only what 下一张 does changes.
  reset({ items: photos.map((f) => item(f)), auto: photos.slice() })
  {
    const { doc } = await mount()
    await sleep(60)
    const jump = jumpBox()
    jump.value = '2'
    jump.dispatch('change', { type: 'change' })
    await sleep(40)
    const before = position()
    const select = rowControl('顺序')[0]
    select.value = 'shuffle'
    select.dispatch('change', { type: 'change' })
    await sleep(60)
    const after = position()
    if (before === 2 && after === 2 && painted(doc).includes('b.jpg')) {
      ok('switching 顺序-名称 → 随机 keeps the photo and its number')
    } else fail(`switching to 随机 moved the position ${before} → ${after}`)
  }

  // The walk itself. Math.random pinned to 0 maps to the lowest slot past the
  // current one, so the sequence is deterministic: a → b → a.
  reset({ items: photos.map((f) => item(f)), auto: photos.slice(), server: { order: 'shuffle' } })
  const realRandom = Math.random
  Math.random = () => 0
  try {
    const { doc } = await mount()
    await sleep(60)
    const button = nextButton()
    if (!button) fail('no 下一张 button — cannot test the random walk')
    else {
      const step = async () => {
        button.click()
        await sleep(60)
        const now = painted(doc)
        return now[now.length - 1]
      }
      const first = painted(doc)[painted(doc).length - 1]
      const second = await step()
      const third = await step()
      if (first === 'a.jpg' && second === 'b.jpg' && third === 'a.jpg') {
        ok('下一张 jumps to a different slot each time: a → b → a')
      } else fail(`random walk should be a → b → a, got ${first} → ${second} → ${third}`)
      if (first !== second && second !== third) ok('a photo never follows itself (1 → 1 is impossible)')
      else fail('the random step repeated the photo on screen')
    }
  } finally {
    Math.random = realRandom
  }
}

// ── 11. manual framing from the preview ────────────────────────────────────────
console.log('\n=== 11. dragging and zooming the preview reframes the wallpaper ===')
{
  const copy = '/dsh-face-wallpaper/image/copy.jpg?c=1536x730@1.25'
  const autoEntry = () => item('copy.jpg', {
    width: 1910, height: 915,
    scale: 1528 / 1910, offsetX: 0, offsetY: 0,
    imgWidth: 3000, imgHeight: 2000,
    source: { scale: 0.6, offsetX: -20, offsetY: -10 },
    src: copy,
  })
  const peekEl = () => allNodes.find((n) => n.className === 'dshwxy-peek')
  const peekResetEl = () => allNodes.find((n) => n.tagName === 'BUTTON' && n.className === 'dshwxy-peek-reset')
  /** The photo layer is the LAST layer of body's background stack. */
  const bgLayer = (doc, prop) => {
    const raw = doc.body.style.getPropertyValue(prop) || ''
    return raw.split(',').pop().trim().split(/\s+/).map(parseFloat)
  }
  const wheel = (peek, deltaY) => peek.dispatch('wheel', {
    type: 'wheel', deltaY, preventDefault() {}, stopPropagation() {},
  })
  const settlePeek = (peek) => {
    peek.getBoundingClientRect = () => ({ left: 0, top: 0, right: 226, bottom: 108, width: 226, height: 108, x: 0, y: 0 })
    peek.clientWidth = 226
  }
  const near = (a, b, eps = 0.3) => Math.abs(a - b) <= eps

  // 11a. Wheel OUT on an auto-framed photo: the window drops the display copy
  // (which only holds the solver's crop) and paints the WHOLE original, fitted
  // inside the window with theme-coloured margins — not a cropped fragment.
  reset({ items: [autoEntry()], auto: ['copy.jpg?c=1536x730@1.25', 'copy.jpg'] })
  {
    const { doc } = await mount()
    await sleep(80)
    const peek = peekEl()
    settlePeek(peek)
    if (!painted(doc).some((n) => n.includes('copy.jpg?c=1536x730@1.25'))) {
      fail('the auto entry did not paint its display copy; cannot test manual framing')
    } else if (!peek) {
      fail('no preview element in the dock')
    } else {
      wheel(peek, 3000)
      await sleep(60)
      const now = painted(doc)
      if (now[now.length - 1] === 'copy.jpg') ok('zooming out switches the painted URL to the original file')
      else fail('zooming out still painted ' + JSON.stringify(now))
      // fit = min(1528/3000, 732/2000) = 0.366 -> 1098 x 732, centred horizontally.
      const size = bgLayer(doc, 'background-size')
      const pos = bgLayer(doc, 'background-position')
      if (near(size[0], 1098) && near(size[1], 732) && near(pos[0], 215) && near(pos[1], 0)) {
        ok('at zoom 1 the whole photo is visible and centred: ' + size.join('x') + ' @ ' + pos.join(','))
      } else fail('zoom 1 painted size ' + size.join('x') + ' at ' + pos.join(','))
      if (peek.dataset.manual === 'true') ok('the preview marks the photo as manually framed')
      else fail('preview data-manual is ' + peek.dataset.manual)
      if (String(peek.style.backgroundImage).includes('/dsh-face-wallpaper/image/copy.jpg"')) {
        ok('the preview paints the same original URL as the window')
      } else fail('the preview painted ' + peek.style.backgroundImage)
      await sleep(300)
      const stored = (settingsOnServer.frameOverrides || {})['copy.jpg']
      if (stored && near(stored.zoom, 1, 1e-6) && near(stored.cx, 0.5, 1e-6) && near(stored.cy, 0.5, 1e-6)) {
        ok('the manual frame is persisted: ' + JSON.stringify(stored))
      } else fail('persisted frameOverrides = ' + JSON.stringify(settingsOnServer.frameOverrides))
    }
  }

  // 11b. Wheel IN zooms around the pointer; dragging moves the wallpaper behind
  // the window in real time; the reset button hands the photo back to the solver.
  reset({ items: [autoEntry()], auto: ['copy.jpg?c=1536x730@1.25', 'copy.jpg'] })
  {
    const { doc, win } = await mount()
    await sleep(80)
    const peek = peekEl()
    settlePeek(peek)
    const beforeSize = bgLayer(doc, 'background-size')
    const beforePos = bgLayer(doc, 'background-position')
    wheel(peek, -120)
    await sleep(60)
    const zoomedSize = bgLayer(doc, 'background-size')
    const zoomedPos = bgLayer(doc, 'background-position')
    // zoom = (0.6 / 0.366) * exp(0.18) ≈ 1.9627; centre anchor keeps cx/cy.
    const zoom = (0.6 / 0.366) * Math.exp(120 * 0.0015)
    const expBgW = 3000 * 0.366 * zoom
    const expBgH = 2000 * 0.366 * zoom
    if (near(zoomedSize[0], expBgW, 1) && near(zoomedSize[1], expBgH, 1) && zoomedSize[0] > beforeSize[0]) {
      ok('wheel up magnifies the photo: ' + zoomedSize.join('x'))
    } else fail('after wheel up size = ' + zoomedSize.join('x') + ', expected ~' + expBgW.toFixed(1) + 'x' + expBgH.toFixed(1))
    if (near(zoomedPos[0], 764 - 0.435556 * expBgW, 1) && near(zoomedPos[1], 366 - 0.313333 * expBgH, 1)) {
      ok('wheel zoom is anchored on the window centre: position ' + zoomedPos.join(','))
    } else fail('after wheel up position = ' + zoomedPos.join(',') + ' (before ' + beforePos.join(',') + ')')

    // Drag right by 10 preview px: the preview is 226 px wide for a 1528 px
    // window, so the wallpaper must move 67.6 px to the right.
    const bgW = zoomedSize[0]
    peek.dispatch('pointerdown', { type: 'pointerdown', button: 0, clientX: 100, clientY: 50, preventDefault() {}, stopPropagation() {} })
    win.dispatchWindow('pointermove', { type: 'pointermove', clientX: 110, clientY: 50 })
    await sleep(40)
    const draggedPos = bgLayer(doc, 'background-position')
    const shift = 10 * (1528 / 226)
    if (near(draggedPos[0], zoomedPos[0] + shift, 1) && near(draggedPos[1], zoomedPos[1], 0.5)) {
      ok('dragging the preview moves the wallpaper by the same amount in real time')
    } else fail('after drag position = ' + draggedPos.join(',') + ', expected x ≈ ' + (zoomedPos[0] + shift).toFixed(1))
    if (peek.dataset.dragging === 'true') ok('the preview shows it is being dragged')
    else fail('preview data-dragging is ' + peek.dataset.dragging)
    win.dispatchWindow('pointerup', { type: 'pointerup' })
    await sleep(320)
    const stored = (settingsOnServer.frameOverrides || {})['copy.jpg']
    const expectedCx = 0.435556 - shift / bgW
    if (stored && near(stored.cx, expectedCx, 1e-3) && near(stored.zoom, zoom, 1e-3)) {
      ok('the dragged frame is persisted: ' + JSON.stringify(stored))
    } else fail('persisted frame = ' + JSON.stringify(stored) + ', expected cx ≈ ' + expectedCx.toFixed(4))
    if (peek.dataset.dragging === 'false') ok('the drag state clears on release')
    else fail('preview data-dragging stuck at ' + peek.dataset.dragging)

    // Reset: back to the display copy and the solver's framing.
    const reset = peekResetEl()
    if (!reset) fail('no 复位 button on the preview')
    else {
      reset.click()
      await sleep(80)
      const now = painted(doc)
      if (now[now.length - 1] === 'copy.jpg?c=1536x730@1.25') ok('复位 returns the photo to its display copy')
      else fail('after reset the window painted ' + JSON.stringify(now))
      if (peek.dataset.manual === 'false') ok('the preview is no longer marked manual')
      else fail('preview data-manual after reset is ' + peek.dataset.manual)
      const after = bgLayer(doc, 'background-position')
      if (near(after[0], beforePos[0], 0.5) && near(after[1], beforePos[1], 0.5)) {
        ok('复位 restores the solver framing')
      } else fail('after reset position = ' + after.join(',') + ', expected ' + beforePos.join(','))
      await sleep(300)
      const map = settingsOnServer.frameOverrides || {}
      if (!('copy.jpg' in map)) ok('复位 removes the stored frame override')
      else fail('frameOverrides still holds ' + JSON.stringify(map))
    }
  }

  // 11c. A photo the host serves as manual (no face, no display copy) is still
  // painted from the original with the user's numbers — "以用户为准".
  reset({
    items: [item('solo.jpg', {
      manual: true, imgWidth: 3000, imgHeight: 2000,
      frame: { zoom: 2, cx: 0.5, cy: 0.5 },
      scale: 0.732, offsetX: -334, offsetY: -366,
      faceScreen: null, faceKpsScreen: null, src: undefined,
    })],
    auto: ['solo.jpg'],
    server: { frameOverrides: { 'solo.jpg': { zoom: 2, cx: 0.5, cy: 0.5 } } },
  })
  {
    const { doc } = await mount()
    await sleep(80)
    const now = painted(doc)
    if (now[now.length - 1] === 'solo.jpg') ok('a manual entry with no face is painted from the original file')
    else fail('manual entry painted ' + JSON.stringify(now))
    const size = bgLayer(doc, 'background-size')
    const pos = bgLayer(doc, 'background-position')
    if (near(size[0], 2196) && near(size[1], 1464) && near(pos[0], -334) && near(pos[1], -366)) {
      ok('its manual zoom/centre is applied as stored: ' + size.join('x') + ' @ ' + pos.join(','))
    } else fail('manual entry painted size ' + size.join('x') + ' at ' + pos.join(','))
    const peek = peekEl()
    if (peek && peek.dataset.manual === 'true') ok('the preview offers 复位 for a manual entry')
    else fail('preview data-manual is ' + (peek && peek.dataset.manual))
    const face = allNodes.find((n) => n.className === 'dshwxy-peek-face')
    if (face && face.style.display === 'none') ok('a photo without a face simply has no red box')
    else fail('face box display is ' + (face && face.style.display))
  }

  // 11d. The red face box follows a manual zoom: it is recomputed from the
  // face's original image coordinates through the live manual transform, so it
  // stays on the face as the photo is reframed by hand.
  {
    const m = { scale: 0.732, offsetX: -334, offsetY: -366 }
    const screen = (x, y) => [((x * m.scale + m.offsetX) / 1528), ((y * m.scale + m.offsetY) / 732)]
    const faceAt = (x, y, w, h) => {
      const [l, t] = screen(x, y)
      const [r, b] = screen(x + w, y + h)
      return { left: l, right: r, top: t, bottom: b }
    }
    reset({
      items: [item('faced.jpg', {
        manual: true, imgWidth: 3000, imgHeight: 2000,
        frame: { zoom: 2, cx: 0.5, cy: 0.5 },
        scale: m.scale, offsetX: m.offsetX, offsetY: m.offsetY,
        faceScreen: faceAt(1000, 500, 300, 400),
        faceKpsScreen: [screen(1100, 600), screen(1200, 600), screen(1150, 700), screen(1100, 750), screen(1200, 750)],
        src: undefined,
      })],
      auto: ['faced.jpg'],
      server: { frameOverrides: { 'faced.jpg': { zoom: 2, cx: 0.5, cy: 0.5 } } },
    })
    const { doc } = await mount()
    await sleep(80)
    const face = allNodes.find((n) => n.className === 'dshwxy-peek-face')
    const peek = peekEl()
    settlePeek(peek)
    const pct = (v) => parseFloat(v)
    // Before zooming out: left = (1000*.732 - 334)/1528 = 26.05%.
    if (face && near(pct(face.style.left), 26.05, 0.05) && near(pct(face.style.top), 0, 0.05)) {
      ok('at zoom 2 the red box sits where the host placed the face')
    } else fail('face box at zoom 2: left=' + (face && face.style.left) + ' top=' + (face && face.style.top))
    wheel(peek, 3000)
    await sleep(60)
    // Zoom 1: fit = 0.366, x = 215, y = 0 -> left = (1000*.366+215)/1528 = 38.02%, top = 500*.366/732 = 25%.
    if (face && near(pct(face.style.left), 38.02, 0.05) && near(pct(face.style.top), 25, 0.05)) {
      ok('zooming out to the whole photo moves the red box with the face')
    } else fail('face box at zoom 1: left=' + (face && face.style.left) + ' top=' + (face && face.style.top))
    const dots = allNodes.filter((n) => n.className === 'dshwxy-peek-kp' && n.style.display !== 'none')
    if (dots.length === 5 && near(pct(dots[0].style.left), (1100 * 0.366 + 215) / 1528 * 100, 0.05)) {
      ok('the five landmarks follow the manual transform too')
    } else fail('landmarks after zoom: ' + dots.map((d) => d.style.left).join(','))
    void doc
  }
}

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'}  (${checks} assertions passed)`)
process.exit(failures === 0 ? 0 : 1)
