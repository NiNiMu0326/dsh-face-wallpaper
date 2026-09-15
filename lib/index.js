/**
 * Host half of the plugin.
 *
 * Serves the photos the pipeline accepted, the crop solved for whatever window
 * the browser actually has, and the user's display settings — over the DSH web
 * server. The browser half does the rendering; this side owns filesystem access
 * and persistence.
 *
 * Routes (all under /dsh-face-wallpaper):
 *   GET  /manifest.json   the accepted set, each crop solved for ?w=&h=
 *   GET  /settings.json   current display settings
 *   POST /settings.json   persist display settings
 *   POST /delete          remove one photo from the project, for good
 *   GET  /image/<file>    one photo, streamed with ETag + Range
 *   GET  /preview/<file>  its labelled thumbnail
 *   GET  /health          diagnostics
 *
 * There is no index file to keep in step with the photos: the set IS whatever is
 * in `assets/photos/used/`, and the framing comes from `faces.json` beside them.
 * A photo cannot be listed unless it is on disk, because the list is the disk.
 */
import fs from 'node:fs'
import path from 'node:path'
import { solveSubjectCrop, KEEPOUT, FACE_CLEARANCE, REFERENCE_DPR, cssClarityFor } from './geometry.js'
import { USED, PREVIEWS, FACE_RECORD, RAW, NO_USED, isPhoto } from './paths.js'
import { readRecord, writeRecord } from './record.js'

const ROUTE = '/dsh-face-wallpaper'

// Settings live outside the package: node_modules may be read-only or replaced on
// update, and these are the user's, not the package's.
const DSH_HOME = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
const SETTINGS_FILE = path.join(DSH_HOME, 'dsh-face-wallpaper.json')

/**
 * The ways the carousel can walk the library.
 *
 * `sequential` follows the manifest, which is `used/` sorted by file name — and
 * the crawler's ids sort in the order the posts went up, so this reads as a
 * timeline. `reverse` is the same walk from the far end, newest first. Both loop
 * back to where they started; `shuffle` starts a fresh round instead.
 */
const ORDER_VALUES = ['shuffle', 'sequential', 'reverse']

export const DEFAULT_SETTINGS = {
  /** Master switch. */
  enabled: true,
  /** Seconds each wallpaper stays before the carousel advances. */
  intervalSeconds: 45,
  /** Which way the carousel walks the library — see `ORDER_VALUES`. */
  order: 'shuffle',
  /** Whether the user stopped the carousel by hand. Persisted because it is a
   *  decision, not a transient: without it every page load set the carousel
   *  running again, so 暂停 lasted exactly as long as the tab. The client keeps
   *  the value it can read synchronously in localStorage and writes both — see
   *  PAUSE_KEY in client.js. */
  paused: false,
  /** How much of the window shells' own background is kept: 0 = fully
   *  transparent (the photo shows through the sidebar and the chat column),
   *  1 = the stock theme (the photo is hidden behind them). */
  panelOpacity: 0.35,
  /** The same idea one layer in: cards, buttons, the composer, thinking blocks.
   *  0 = pure glass, 1 = the stock opaque surfaces. */
  cardOpacity: 0.8,
  /** Overall wallpaper opacity, 0..1. */
  wallpaperOpacity: 1,
  /** Dimming applied over the photo so text stays readable, 0..1. */
  dim: 0.25,
  /** Theme accent override; empty string keeps the stock accent. */
  accent: '',
  /** File name of the wallpaper on screen, written as the carousel advances so
   *  the next page load — and the next restart — resumes on that photo instead
   *  of jumping back to the top of the list. */
  current: '',
  /** UI text polarity the user picked by hand, one entry per photo:
   *  `{ "<file>": "white" | "black" }`. A photo with no entry follows the
   *  automatic reading of its own middle-area colour, so this map is both the
   *  record of what the user overrode and the thing that outranks the automatic
   *  answer — removing an entry is how a photo goes back to automatic. */
  textOverrides: {},
  /** Where the user left the control dock: `{ edge, along }`, `along` being the
   *  fraction of that edge it sits at. Kept here as well as in the browser so the
   *  dock opens where it was left even after the browser's storage is cleared —
   *  the same two-store arrangement as `current`. */
  dockPose: { edge: 'right', along: 0.5 },
}

/**
 * Keep only what a polarity override can legitimately be: a file name mapped to
 * `white` or `black`.
 *
 * The map reaches this function straight from the dock, is merged into the
 * settings document verbatim, and is re-served to every client, so nothing about
 * it is assumed: wrong types, wrong values, absurd keys and non-objects are all
 * dropped rather than trusted. The cap exists because the map is written on every
 * hand adjustment and is never pruned by use — one entry per adjusted photo stays
 * far below it, and a stuck client must not be able to grow the settings file
 * without bound.
 */
const TEXT_OVERRIDE_LIMIT = 2000

function sanitiseTextOverrides(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const entries = Object.entries(value).filter(([key, mode]) =>
    typeof key === 'string' && key.length > 0 && key.length <= 200 && (mode === 'white' || mode === 'black'))
  return Object.fromEntries(entries.slice(-TEXT_OVERRIDE_LIMIT))
}

const DOCK_EDGES = ['left', 'right', 'top', 'bottom']

/** A dock position, or the default one. Anything else would place it off-screen. */
function sanitiseDockPose(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { edge: 'right', along: 0.5 }
  const along = Number(value.along)
  return {
    edge: DOCK_EDGES.includes(value.edge) ? value.edge : 'right',
    along: Number.isFinite(along) ? Math.min(1, Math.max(0, along)) : 0.5,
  }
}

function readSettings() {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) return { ...DEFAULT_SETTINGS }
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
    return { ...DEFAULT_SETTINGS, ...saved }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

function writeSettings(patch) {
  const next = { ...readSettings(), ...patch }
  // Only keep known keys, and clamp the numeric ones.
  const clean = { ...DEFAULT_SETTINGS }
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in next) clean[k] = next[k]
  clean.intervalSeconds = Math.min(3600, Math.max(5, Number(clean.intervalSeconds) || 45))
  for (const k of ['panelOpacity', 'cardOpacity', 'wallpaperOpacity', 'dim']) {
    clean[k] = Math.min(1, Math.max(0, Number(clean[k]) || 0))
  }
  clean.order = ORDER_VALUES.includes(clean.order) ? clean.order : 'shuffle'
  clean.accent = typeof clean.accent === 'string' ? clean.accent : ''
  clean.current = typeof clean.current === 'string' ? clean.current : ''
  clean.textOverrides = sanitiseTextOverrides(clean.textOverrides)
  clean.dockPose = sanitiseDockPose(clean.dockPose)
  fs.mkdirSync(DSH_HOME, { recursive: true })
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(clean, null, 2), 'utf8')
  return clean
}

/** Every photo in `used/`, sorted. */
function usedPhotos() {
  try {
    return fs.readdirSync(USED).filter(isPhoto).sort()
  } catch (err) {
    return []
  }
}

let cache = null
let cacheKey = ''

/**
 * Round a solved number to the precision the renderer can actually use.
 *
 * Every value below ends up in a CSS pixel or percentage string that the client
 * truncates with `toFixed(1)` or `toFixed(2)` — `background-size` to a tenth of a
 * pixel, the preview's boxes to a hundredth of a percent. Serialising the full
 * double instead costs 17 significant digits per number and buys nothing that
 * survives the round trip, and the manifest carries them for every photo in the
 * library: at 2105 photos the unrounded document is 1.70 MB and the rounded one
 * 1.08 MB, which is 557 KB against 235 KB once the web server gzips it. The
 * client fetches this document on every load AND on every debounced resize.
 *
 * The precisions are chosen from the multipliers, not guessed: `scale` is
 * multiplied by an image width in the thousands, so six decimals hold the painted
 * size to well under a hundredth of a pixel; the normalised spans are multiplied
 * by a window width and then truncated to a tenth of a pixel, so five decimals
 * leave two orders of magnitude of headroom.
 */
const round = (value, digits) => {
  if (!Number.isFinite(value)) return 0
  const f = 10 ** digits
  return Math.round(value * f) / f
}

/**
 * The manifest: the accepted photos, with each crop solved for this window.
 *
 * The list is `used/` itself and the framing comes from the record, so there is
 * nothing to keep in step — a photo deleted, moved or added by hand shows up
 * correctly on the next request, and no second copy of the truth can go stale.
 * Cached on the directory listing plus the record's mtime, which is what makes
 * rebuilding it cheap enough not to persist it.
 */
function manifest(viewport, dpr) {
  const files = usedPhotos()
  // The density is part of the cache key because it changes the ANSWER: at DPR 2
  // the same photo solves to a wider crop or is refused. Without it a window move
  // onto a denser screen would keep being served the crop solved for the old one.
  const density = dpr >= 0.5 && dpr <= 8 ? dpr : REFERENCE_DPR
  let recordMtime = 0
  try { recordMtime = fs.statSync(FACE_RECORD).mtimeMs } catch (err) { /* no record yet */ }
  const key = [files.length, files[0] || '', files[files.length - 1] || '', recordMtime, viewport.width, viewport.height, density].join('|')
  if (cache && cacheKey === key) return cache

  const record = readRecord(FACE_RECORD)
  const items = []
  let unknown = 0
  for (const file of files) {
    const entry = record.get(file)
    // No entry, or nothing usable in it: `reconcile` will put this photo back in
    // the queue on the next classifier run, so it is simply not part of the set
    // until then rather than being served unframed.
    if (!entry || !entry.subject || !Array.isArray(entry.faces) || !entry.faces.length) { unknown++; continue }
    const subject = {
      imgW: entry.width, imgH: entry.height,
      px0: entry.subject.px0, px1: entry.subject.px1,
      py0: entry.subject.py0, py1: entry.subject.py1,
      face: entry.face || entry.faces[0],
    }
    // The same clarity ceiling the classifier files by, re-applied per request: a
    // bigger window needs a bigger scale for the same photo, so one that was crisp
    // at the classified viewport can need enlarging at this one. Such a photo is
    // dropped from the manifest rather than painted soft.
    //
    // The ceiling is a PHYSICAL pixel rule (see CLARITY_MAX_UPSCALE) and the scale
    // the solver returns is in CSS pixels, so the density has to divide out here.
    // It comes from the client; without it there is no answer, and the reference
    // density is the honest one to assume because it is the density the library
    // was classified for.
    const crop = solveSubjectCrop(subject, viewport, { keepout: KEEPOUT, clarity: cssClarityFor(density) })
    if (!crop.ok) continue
    items.push({
      file,
      width: entry.width,
      height: entry.height,
      scale: round(crop.scale, 6),
      offsetX: round(crop.offsetX, 2),
      offsetY: round(crop.offsetY, 2),
      subjectOnScreen: { lo: round(crop.subjectOnScreen.lo, 5), hi: round(crop.subjectOnScreen.hi, 5) },
      subjectVertical: { top: round(crop.subjectVertical.top, 5), bottom: round(crop.subjectVertical.bottom, 5) },
      faceScreen: crop.faceBoxOnScreen && {
        left: round(crop.faceBoxOnScreen.left, 5),
        right: round(crop.faceBoxOnScreen.right, 5),
        top: round(crop.faceBoxOnScreen.top, 5),
        bottom: round(crop.faceBoxOnScreen.bottom, 5),
      },
      faceKpsScreen: crop.faceKpsOnScreen && crop.faceKpsOnScreen.map(([x, y]) => [round(x, 5), round(y, 5)]),
    })
  }
  cache = { items, unknown, viewport }
  cacheKey = key
  return cache
}

const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }

function sendJson(res, body, status = 200) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(Buffer.byteLength(text)),
  })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > 1e6) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Stream one file, with ETag and Range so the browser can cache and seek.
 *
 * Resolve, then verify containment: a traversal attempt must not escape the
 * directory being served.
 */
function serveFile(req, res, root, name) {
  const target = path.resolve(root, name)
  if (!target.startsWith(root + path.sep)) { res.writeHead(403); res.end('forbidden'); return }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404); res.end('not found'); return }

  const stat = fs.statSync(target)
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`
  const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream'
  if (req.headers['if-none-match'] === etag) { res.writeHead(304); res.end(); return }

  const range = req.headers.range
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range)
    if (m) {
      const start = m[1] ? Number(m[1]) : 0
      const end = m[2] ? Number(m[2]) : stat.size - 1
      if (start <= end && end < stat.size) {
        res.writeHead(206, {
          'Content-Type': type,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(end - start + 1),
          ETag: etag,
          'Cache-Control': 'public, max-age=86400',
        })
        const stream = fs.createReadStream(target, { start, end })
        stream.on('error', () => res.destroy())
        res.on('close', () => stream.destroy())
        stream.pipe(res)
        return
      }
    }
  }

  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': String(stat.size),
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Cache-Control': 'public, max-age=86400',
  })
  const stream = fs.createReadStream(target)
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.destroy())
  stream.pipe(res)
}

/**
 * Remove one photo from the project.
 *
 * A deletion is a deletion: the photo and its labelled thumbnail are unlinked and
 * the record entry is dropped. There is no exclusion list and no second copy to
 * find later — the file is in `used/` or it is nowhere, and after this it is
 * nowhere. A loose file of the same name in `raw/` or `no_used/` goes too, since a
 * photo the user deleted should not be sitting in the queue waiting to come back.
 *
 * The world is injectable so the test can run this against a temporary tree
 * instead of the real one: a destructive function that can only be exercised for
 * real is a destructive function that ships untested.
 */
export function deletePhoto(file, world = {}) {
  const dirs = world.dirs || [USED, PREVIEWS, RAW, NO_USED]
  const recordFile = world.recordFile || FACE_RECORD
  const removed = []

  for (const dir of dirs) {
    const target = path.resolve(dir, file)
    if (!target.startsWith(path.resolve(dir) + path.sep)) continue
    try {
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        fs.unlinkSync(target)
        removed.push(target)
      }
    } catch (err) { /* a locked file must not abort the rest of the delete */ }
  }

  let recordDropped = false
  try {
    const record = readRecord(recordFile)
    if (record.delete(file)) {
      writeRecord(recordFile, record)
      recordDropped = true
    }
  } catch (err) { /* the record is rebuildable: a failure here is not fatal */ }

  // The manifest is rebuilt from the listing and the record, and the cache is
  // keyed by both — cleared so the next request sees the deletion immediately.
  cacheKey = ''
  return { removed, recordDropped }
}

export const name = 'dsh-face-wallpaper'
export const inject = ['webServer']

export function apply(ctx) {
  const disposers = []

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/manifest.json`,
    handler: (req, res) => {
      // The browser asks for its own window, so the crop it receives is solved for
      // the window it is about to paint into. Absent or absurd values fall back to
      // a common desktop size, and the same for the density — see `manifest`.
      const query = new URL(req.url || '/', 'http://localhost').searchParams
      const wantW = Math.round(Number(query.get('w')) || 0)
      const wantH = Math.round(Number(query.get('h')) || 0)
      const wantDpr = Number(query.get('dpr'))
      const viewport = wantW >= 320 && wantH >= 240 && wantW <= 10000 && wantH <= 10000
        ? { width: wantW, height: wantH }
        : { width: 1528, height: 680 }
      const dpr = wantDpr >= 0.5 && wantDpr <= 8 ? wantDpr : REFERENCE_DPR
      const shown = manifest(viewport, dpr)
      sendJson(res, {
        ok: true,
        count: shown.items.length,
        unknown: shown.unknown,
        viewport: viewport,
        // Echoed so the panel and the dock's diagnostics can say which density the
        // crops in hand were solved for; it is not recoverable from the numbers.
        dpr: dpr,
        keepout: KEEPOUT,
        // Which point on the face box has to clear the band, straight from the
        // solver's own constant: the dock draws its dashed line here, and a copy
        // of the number on the client could quietly disagree with the rule the
        // crops were solved against.
        clearance: FACE_CLEARANCE,
        missing: shown.items.length ? undefined : 'no photos yet — put images in assets/photos/raw and run: node classifier/classify.mjs',
        items: shown.items,
      })
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/settings.json`,
    handler: async (req, res) => {
      if (req.method === 'POST' || req.method === 'PUT') {
        try {
          const patch = JSON.parse(await readBody(req))
          sendJson(res, { ok: true, settings: writeSettings(patch) })
        } catch (err) {
          sendJson(res, { ok: false, error: String(err && err.message) }, 400)
        }
        return
      }
      sendJson(res, { ok: true, settings: readSettings(), defaults: DEFAULT_SETTINGS })
    },
  }))

  // Deleting one photo. POST { file } — see deletePhoto.
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/delete`,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, { ok: false, error: 'POST a JSON body: { file }' }, 405)
        return
      }
      try {
        const body = JSON.parse(await readBody(req))
        if (typeof body.file !== 'string' || !body.file) {
          sendJson(res, { ok: false, error: 'file must be a non-empty string' }, 400)
          return
        }
        const result = deletePhoto(body.file)
        const viewport = body.viewport && body.viewport.width >= 320 ? body.viewport : { width: 1528, height: 680 }
        const dpr = Number(body.dpr) > 0 ? Number(body.dpr) : REFERENCE_DPR
        sendJson(res, { ok: true, deleted: body.file, removed: result.removed.length, recordDropped: result.recordDropped, count: manifest(viewport, dpr).items.length })
      } catch (err) {
        sendJson(res, { ok: false, error: String(err && err.message) }, 400)
      }
    },
  }))

  // Photos live under a prefix route so filenames stay a single path segment.
  //
  // The registered prefix must NOT end in "/". The matcher accepts a route when
  // `pathname === prefix || pathname.startsWith(prefix + "/")`, so registering
  // ".../image/" would demand ".../image//<file>" and every request would fall
  // through to the SPA fallback as a 404.
  const IMAGE_PREFIX = `${ROUTE}/image`
  disposers.push(ctx.webServer.register({
    kind: 'prefix',
    path: IMAGE_PREFIX,
    handler: (req, res) => {
      const name = decodeURIComponent(req.url.slice(IMAGE_PREFIX.length + 1).split('?')[0])
      serveFile(req, res, USED, name)
    },
  }))

  const PREVIEW_PREFIX = `${ROUTE}/preview`
  disposers.push(ctx.webServer.register({
    kind: 'prefix',
    path: PREVIEW_PREFIX,
    handler: (req, res) => {
      const name = decodeURIComponent(req.url.slice(PREVIEW_PREFIX.length + 1).split('?')[0])
      serveFile(req, res, PREVIEWS, name)
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/health`,
    handler: (req, res) => {
      const record = readRecord(FACE_RECORD)
      sendJson(res, {
        ok: true,
        used: usedPhotos().length,
        // The count at the density the library is classified for: a health check
        // has no client, and this is the number that has to agree with `used/`.
        framed: manifest({ width: 1528, height: 680 }, REFERENCE_DPR).items.length,
        recordEntries: record.size,
        settingsFile: SETTINGS_FILE,
      })
    },
  }))

  return () => { for (const d of disposers) { try { d() } catch {} } }
}
