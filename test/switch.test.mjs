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
  enabled: true, intervalSeconds: 45, order: 'sequential', paused: false,
  panelOpacity: 0.35, cardOpacity: 0.8, wallpaperOpacity: 1, dim: 0.25,
  accent: '', current: '', textOverrides: {}, dockPose: { edge: 'right', along: 0.5 },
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

function manifestBody(items) {
  return {
    ok: true, count: items.length, viewport: { width: 1528, height: 732 },
    keepout: { left: 0.4, right: 0.7 }, clearance: 0.6667, items,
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
    addEventListener() {}, removeEventListener() {},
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

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'}  (${checks} assertions passed)`)
process.exit(failures === 0 ? 0 : 1)
