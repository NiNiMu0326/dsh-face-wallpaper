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
 *   GET  /image/<file>    one photo, streamed with ETag + Range; `?c=<WxH@dpr>`
 *                         serves the screen-sized copy cached under data/display
 *   GET  /preview/<file>  its labelled thumbnail
 *   GET  /health          diagnostics
 *
 * There is no index file to keep in step with the photos: the set IS whatever is
 * in `assets/photos/used/`, and the framing comes from `faces.json` beside them.
 * A photo cannot be listed unless it is on disk, because the list is the disk.
 */
import fs from 'node:fs'
import path from 'node:path'
import { solveSubjectCrop, manualCrop, KEEPOUT, FACE_CLEARANCE, REFERENCE_DPR, cssClarityFor, USER_MIN_ZOOM, USER_MAX_ZOOM } from './geometry.js'
import { USED, PREVIEWS, FACE_RECORD, RAW, NO_USED, DISPLAY, isPhoto } from './paths.js'
import { readRecord, writeRecord } from './record.js'
import { readTones, measureMissing, toneCoverage, TONE_RECORD } from './measure.js'
import { INK_MODES, WHITE_BELOW } from './tone.js'
import {
  displayGeometry, displayPath, displayPlan, displayQuery,
  ensureDisplay, parseDisplayQuery, pruneDisplay, subjectOf,
} from './display.js'

const ROUTE = '/dsh-face-wallpaper'

// Settings live outside the package: node_modules may be read-only or replaced on
// update, and these are the user's, not the package's.
const DSH_HOME = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
const SETTINGS_FILE = path.join(DSH_HOME, 'dsh-face-wallpaper.json')

/**
 * The ways the carousel can walk the library.
 *
 * Two keys × two directions, plus the random round:
 *
 *   `name` / `name-reverse`
 *       follow the manifest, which is `used/` sorted by file name. That is NOT a
 *       timeline: exported file names often lead with a random or type prefix that
 *       dominates the string sort, so the library is walked in prefix blocks with
 *       the rest of the name inside each block. The honest name for the key is
 *       therefore the file name.
 *   `time` / `time-reverse`
 *       follow the file's own mtime. For a library added in batches this groups
 *       each batch together — the newest batch is one contiguous run at one end —
 *       which is what "show me the photos I just added" needs.
 *   `shuffle`
 *       deals a fresh round every time.
 *
 * The non-shuffle walks loop back to where they started; only `shuffle` changes
 * the sequence when it does.
 */
const ORDER_VALUES = ['shuffle', 'name', 'name-reverse', 'time', 'time-reverse']

/** `order` values written by builds that only had the two name walks. */
const LEGACY_ORDER = { sequential: 'name', reverse: 'name-reverse' }

/** An order the client understands, with the old two names mapped onto the new ones. */
function normaliseOrder(value) {
  const mapped = LEGACY_ORDER[value] || value
  return ORDER_VALUES.includes(mapped) ? mapped : 'shuffle'
}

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
  /**
   * Which photos the carousel is allowed to show: `'auto'` (everything),
   * `'dark'` (only photos that want white ink) or `'light'` (only black ink).
   *
   * A FILTER and nothing else. It decides which photos are in the round; `order`
   * decides how the round is walked, and the two never touch — 深色+随机,
   * 浅色+顺序 and 正常+倒序 are the same three lines of code with a different
   * pool behind them.
   *
   * The pool depends on `dim` as well, because the veil really does change which
   * ink reads better, so dragging that slider moves photos between the pools.
   */
  inkMode: 'auto',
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
  /** Manual framing the user set by dragging / wheel-zooming the preview, one
   *  entry per photo: `{ "<file>": { zoom, cx, cy } }` (see `manualCrop` in
   *  geometry.js). A photo with an entry is painted from its ORIGINAL file with
   *  exactly this framing — the face solver, the keep-out band and the clarity
   *  gate are all skipped, because the user's choice outranks the automatic
   *  composition. Removing the entry hands the photo back to the solver. */
  frameOverrides: {},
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

/**
 * Keep only well-formed manual frames: a file name mapped to `{ zoom, cx, cy }`
 * with finite numbers, clamped to the ranges `manualCrop` accepts. Same threat
 * model as `sanitiseTextOverrides` — the map comes straight from the dock and is
 * written verbatim — plus rounding, because a frame is stored on every drag
 * settle and raw floats would bloat the settings file for no visible gain.
 */
const FRAME_OVERRIDE_LIMIT = 2000

function sanitiseFrameOverrides(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const entries = []
  for (const [key, raw] of Object.entries(value)) {
    if (typeof key !== 'string' || !key || key.length > 200) continue
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const zoom = Number(raw.zoom)
    const cx = Number(raw.cx)
    const cy = Number(raw.cy)
    if (!Number.isFinite(zoom) || !Number.isFinite(cx) || !Number.isFinite(cy)) continue
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
    entries.push([key, {
      zoom: Math.round(clamp(zoom, USER_MIN_ZOOM, USER_MAX_ZOOM) * 1e6) / 1e6,
      cx: Math.round(clamp(cx, 0, 1) * 1e6) / 1e6,
      cy: Math.round(clamp(cy, 0, 1) * 1e6) / 1e6,
    }])
  }
  return Object.fromEntries(entries.slice(-FRAME_OVERRIDE_LIMIT))
}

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
    // Normalised on READ as well as on write: a settings file from before the
    // four-way split still says `sequential`, and the client's dropdown has no
    // such option — it would show an empty box until the next save.
    return { ...DEFAULT_SETTINGS, ...saved, order: normaliseOrder(saved.order) }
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
  clean.order = normaliseOrder(clean.order)
  clean.inkMode = INK_MODES.includes(clean.inkMode) ? clean.inkMode : 'auto'
  clean.accent = typeof clean.accent === 'string' ? clean.accent : ''
  clean.current = typeof clean.current === 'string' ? clean.current : ''
  clean.textOverrides = sanitiseTextOverrides(clean.textOverrides)
  clean.frameOverrides = sanitiseFrameOverrides(clean.frameOverrides)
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

/**
 * The face record, cached on its mtime.
 *
 * The manifest pass already reads it once per rebuild, but the display-copy
 * route is a second reader that arrives per image; parsing a 1.3 MB document
 * again for every 下一张 would cost more than the copy it is trying to save.
 */
let recordCache = null
let recordCacheMtime = 0
function faceRecord() {
  let mtime = 0
  try { mtime = fs.statSync(FACE_RECORD).mtimeMs } catch (err) { /* no record yet */ }
  if (recordCache && recordCacheMtime === mtime) return recordCache
  recordCache = readRecord(FACE_RECORD)
  recordCacheMtime = mtime
  return recordCache
}

/** The window shape the client last asked for, so the warm script can match it. */
let shownShape = ''

let cache = null
let cacheKey = ''

/**
 * State of the background tone pass, at module scope because the pass is started
 * from two places — the plugin mounting and a manifest rebuild that noticed a
 * photo with no tone — and "is one already running" is a fact about the process,
 * not about either caller.
 */
let passRunning = false
let backfillTimer = null
let stopping = false

/** Long enough to coalesce a resize burst, short enough to feel immediate. */
const BACKFILL_DELAY_MS = 5000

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
 * One manifest item for a photo the user framed by hand.
 *
 * A manual frame outranks everything the solver would have decided: the crop is
 * the user's `{ zoom, cx, cy }` (see `manualCrop`), the clarity gate is not
 * applied (they asked for that zoom), and the photo is served from the ORIGINAL
 * file — there is deliberately no `src` display copy, because the copy only
 * contains the solver's crop and zooming out on it would show cut-off edges
 * instead of the rest of the photo. `imgWidth`/`imgHeight` let the client
 * recompute the same framing live when the window resizes or while dragging.
 *
 * Face boxes are still placed with the manual transform when the record has a
 * face, so the preview's red box follows the face the user moved; a record with
 * no face simply has no box and is equally valid.
 */
function manualItem(file, entry, m, viewport, tone, mtime) {
  const W = viewport.width
  const H = viewport.height
  const face = entry.face || (Array.isArray(entry.faces) ? entry.faces[0] : null)
  const subj = entry.subject
  const faceScreen = face ? {
    left: round((face.x * m.scale + m.offsetX) / W, 5),
    right: round(((face.x + face.w) * m.scale + m.offsetX) / W, 5),
    top: round((face.y * m.scale + m.offsetY) / H, 5),
    bottom: round(((face.y + face.h) * m.scale + m.offsetY) / H, 5),
  } : null
  const faceKpsScreen = face && Array.isArray(face.kps)
    ? face.kps.map(([kx, ky]) => [
      round((kx * m.scale + m.offsetX) / W, 5),
      round((ky * m.scale + m.offsetY) / H, 5),
    ])
    : null
  const subjectOnScreen = subj ? {
    lo: round((subj.px0 * m.scale + m.offsetX) / W, 5),
    hi: round((subj.px1 * m.scale + m.offsetX) / W, 5),
  } : { lo: 0, hi: 1 }
  const subjectVertical = subj ? {
    top: round((subj.py0 * m.scale + m.offsetY) / H, 5),
    bottom: round((subj.py1 * m.scale + m.offsetY) / H, 5),
  } : { top: 0, bottom: 1 }
  return {
    file,
    width: entry.width,
    height: entry.height,
    imgWidth: entry.width,
    imgHeight: entry.height,
    mtime: Math.round(mtime),
    tone,
    scale: round(m.scale, 6),
    offsetX: round(m.offsetX, 2),
    offsetY: round(m.offsetY, 2),
    frame: { zoom: round(m.zoom, 6), cx: round(m.cx, 6), cy: round(m.cy, 6) },
    manual: true,
    subjectOnScreen,
    subjectVertical,
    faceScreen,
    faceKpsScreen,
  }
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
  // The tone sidecar's mtime is in the key for the same reason the record's is:
  // a background pass writes it while the server is up, and every item's `tone`
  // — and therefore every mode's pool — changes when it does.
  let toneMtime = 0
  try { toneMtime = fs.statSync(TONE_RECORD).mtimeMs } catch (err) { /* nothing measured yet */ }
  // Manual frames change the geometry the manifest returns without touching any
  // file the other keys watch, so the frame map itself is part of the key.
  const frames = readSettings().frameOverrides || {}
  const key = [files.length, files[0] || '', files[files.length - 1] || '', recordMtime, toneMtime, viewport.width, viewport.height, density, JSON.stringify(frames)].join('|')
  if (cache && cacheKey === key) return cache

  const record = faceRecord()
  const tones = readTones(TONE_RECORD) || new Map()
  const items = []
  let unknown = 0
  for (const file of files) {
    const entry = record.get(file)
    // What the photo was measured to be, where the text sits. Null until the
    // background pass reaches it, and null is a real answer the client handles:
    // a photo the filter cannot place stays visible in every mode rather than
    // being sorted into a pool by a guess.
    const measured = tones.get(file)
    const tone = measured && typeof measured.tone === 'number' ? measured.tone : null
    // When the file landed here, for the `time` orders. Not the post date and not
    // the capture date: EXIF is usually stripped and the crawler's own log is not
    // part of this project, while mtime exists for every photo and survives the
    // classifier's moves. For a library built in batches, that is the batch.
    let mtime = 0
    try { mtime = fs.statSync(path.join(USED, file)).mtimeMs } catch (err) { /* gone since the listing */ }

    // A photo the user has framed by hand is served from the user's numbers and
    // nothing else — before any face / clarity check, because those exist to
    // guess a good framing and the user has already decided one.
    const frame = frames[file]
    if (frame && entry && entry.width > 0 && entry.height > 0) {
      const m = manualCrop(frame, entry.width, entry.height, viewport)
      if (m.ok) {
        items.push(manualItem(file, entry, m, viewport, tone, mtime))
        continue
      }
    }

    // No entry, or nothing usable in it: `reconcile` will put this photo back in
    // the queue on the next classifier run, so it is simply not part of the set
    // until then rather than being served unframed.
    if (!entry || !entry.subject || !Array.isArray(entry.faces) || !entry.faces.length) { unknown++; continue }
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
    const crop = solveSubjectCrop(subjectOf(entry), viewport, { keepout: KEEPOUT, clarity: cssClarityFor(density) })
    if (!crop.ok) continue
    // The photo the browser will actually paint: the same crop, rendered at the
    // window's physical size. Its geometry replaces the original's on the wire —
    // `width * scale` still lands on the solved window width, and both offsets are
    // zero — so nothing in the client's paint maths has to learn about copies.
    // `src` carries the copy's URL; a photo close enough to display size keeps the
    // original and no `src`, which is why the client must handle both.
    const plan = displayPlan(entry, viewport, density, crop)
    const shown = plan ? displayGeometry(plan, viewport) : null
    items.push({
      file,
      width: shown ? shown.width : entry.width,
      height: shown ? shown.height : entry.height,
      // The original's dimensions and solved framing travel alongside the copy's
      // geometry: the moment the user starts dragging or zooming this photo the
      // client drops the pre-cropped copy and paints the full original, and these
      // are the numbers it needs to continue from the framing currently on screen.
      imgWidth: entry.width,
      imgHeight: entry.height,
      source: {
        scale: round(crop.scale, 6),
        offsetX: round(crop.offsetX, 2),
        offsetY: round(crop.offsetY, 2),
      },
      mtime: Math.round(mtime),
      tone,
      scale: round(shown ? shown.scale : crop.scale, 6),
      offsetX: round(shown ? shown.offsetX : crop.offsetX, 2),
      offsetY: round(shown ? shown.offsetY : crop.offsetY, 2),
      src: plan ? `${ROUTE}/image/${encodeURIComponent(file)}?c=${displayQuery(viewport, density)}` : undefined,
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
  // A photo whose tone is missing is one the modes cannot place — it stays
  // visible in all of them, which is safe but means the filter is not doing its
  // job for it. Rebuilding the manifest is exactly the moment that becomes true
  // (a new photo, or a measurement that failed and was never retried), so it is
  // also the moment to go and measure it. Debounced, because this fires on every
  // window resize.
  scheduleToneBackfill()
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
 * Serve the screen-sized copy of one photo, rendering it if this is the first ask.
 *
 * The crop is re-solved here from the same inputs the manifest used, so the copy
 * cannot disagree with the geometry the client was handed. They could drift only
 * if `faces.json` changed between the manifest fetch and the image request, and
 * then the next manifest rebuild corrects the client as well.
 *
 * Anything unexpected falls back to the original file: a photo is better served
 * than refused, and a route that guesses wrong on the very first frame after a
 * deploy must not take the gallery down.
 */
async function serveDisplay(req, res, name, want) {
  const source = path.resolve(USED, name)
  if (!source.startsWith(path.resolve(USED) + path.sep)) { serveFile(req, res, USED, name); return }
  const entry = faceRecord().get(name)
  if (!entry || !entry.subject || !Array.isArray(entry.faces) || !entry.faces.length) { serveFile(req, res, USED, name); return }
  const crop = solveSubjectCrop(subjectOf(entry), want.viewport, { keepout: KEEPOUT, clarity: cssClarityFor(want.dpr) })
  const plan = displayPlan(entry, want.viewport, want.dpr, crop)
  if (!plan) { serveFile(req, res, USED, name); return }
  const target = displayPath(DISPLAY, name, want.viewport, want.dpr)
  await ensureDisplay(source, plan, target)
  serveFile(req, res, DISPLAY, path.relative(DISPLAY, target))
}

/**
 * Remember which window shape the browser last asked about.
 *
 * `scripts/build-display.mjs` reads this file to warm the copies for the shape
 * the app is actually using — without it the warm pass would have to guess
 * between 1536x730, 1920x1080 and whatever the user's window really is, and a
 * guess is a cache that misses on every photo.
 */
function rememberViewport(viewport, dpr) {
  const shape = displayQuery(viewport, dpr)
  if (shape === shownShape) return
  shownShape = shape
  try {
    fs.mkdirSync(DISPLAY, { recursive: true })
    fs.writeFileSync(path.join(DISPLAY, 'last-viewport.json'), JSON.stringify({
      viewport: { width: Math.round(viewport.width), height: Math.round(viewport.height) },
      dpr,
      query: shape,
      at: new Date().toISOString(),
    }, null, 2), 'utf8')
  } catch (err) { /* diagnostics only: warming is an optimisation, not a requirement */ }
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

/**
 * Measure whatever the tone sidecar is missing, in the background.
 *
 * Started when the plugin mounts and never awaited. It exists so the dark/light
 * modes have a whole library to filter the first time they are asked, without
 * anybody running a command — and it is resumable and per-photo, so being
 * interrupted by a restart costs only the photos that were in flight.
 *
 * Failure is not fatal and not silent: the pass reports what it could not read,
 * and a photo it could not read keeps whatever it had. A photo with NO tone is
 * shown in every mode, which is the safe direction — a mode must not be able to
 * hide a photo it has never seen.
 */
function backfillTones() {
  if (passRunning) return
  let coverage
  try { coverage = toneCoverage(readTones(TONE_RECORD) || new Map()) } catch (err) { return }
  if (!coverage.missing) return
  passRunning = true
  const started = Date.now()
  measureMissing({
    shouldStop: () => stopping,
    onProgress: ({ done, of }) => {
      if (done % 200 === 0 || done === of) console.log(`[dsh-face-wallpaper] measured ${done}/${of} photos`)
    },
  }).then((result) => {
    // The manifest caches on the sidecar's mtime, which has just changed.
    cacheKey = ''
    const failed = result.failed.length ? `, ${result.failed.length} could not be read` : ''
    console.log(`[dsh-face-wallpaper] tone pass: ${result.measured} measured, ${result.skipped} already known${failed}, ${((Date.now() - started) / 1000).toFixed(0)}s`)
    for (const f of result.failed.slice(0, 5)) console.log(`[dsh-face-wallpaper]   could not read ${f.name}: ${f.error}`)
    // A photo that failed is retried by the next pass; one that keeps failing is
    // reported every time rather than swallowed.
    if (result.failed.length) console.log('[dsh-face-wallpaper]   those photos stay visible in every mode until they can be read')
  }).catch((err) => {
    console.log(`[dsh-face-wallpaper] tone pass failed: ${String((err && err.message) || err)}`)
  }).finally(() => { passRunning = false })
}

/**
 * Run a pass soon, unless one is already running.
 *
 * Called from the manifest rebuild, which is where "some photo has no tone"
 * becomes observable — a photo added while the server was up, or one a previous
 * pass could not read. Debounced because the rebuild also fires on every resize,
 * and coalesced with `passRunning` so a burst cannot start two passes over the
 * same library.
 */
function scheduleToneBackfill() {
  if (passRunning || stopping || backfillTimer) return
  backfillTimer = setTimeout(() => { backfillTimer = null; backfillTones() }, BACKFILL_DELAY_MS)
  // Does not hold the process open on its own.
  if (backfillTimer && typeof backfillTimer.unref === 'function') backfillTimer.unref()
}

export function apply(ctx) {
  const disposers = []

  // Before the routes, because the pass is long and the sooner it starts the
  // sooner the modes have something to filter.
  stopping = false
  disposers.push(() => {
    stopping = true
    if (backfillTimer) { clearTimeout(backfillTimer); backfillTimer = null }
  })
  backfillTones()
  // Display copies are keyed by window shape; a resizing session leaves one set of
  // the whole library per shape behind. Keep the newest few; deleting a directory
  // tree at startup is cheap and nobody is waiting on it.
  try { pruneDisplay(DISPLAY, 3) } catch (err) { /* a busy copy is dealt with next boot */ }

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
      // Before the reply, because the warm script reads the file and a window that
      // has just been opened is the one whose copies are worth rendering first.
      rememberViewport(viewport, dpr)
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
        // The ink threshold, for the same reason as `clearance`: the client turns
        // a photo's stored tone into an ink with it, and it must be the number the
        // measurements were taken against rather than a copy that can drift.
        toneThreshold: WHITE_BELOW,
        // Deliberately NOT the per-mode pool sizes. Those depend on `dim`, on the
        // pins and on the mode, all of which move without a reload — a count sent
        // once per manifest fetch is wrong until the next one, and pinning a photo
        // does not fetch one. The client counts them itself from the same rule it
        // filters by; that is the only way the number on a button and the round the
        // carousel deals can be guaranteed to be the same number.
        // How much of the library the filter can actually place. A mode that is
        // silently filtering only the photos the pass has reached looks exactly
        // like a mode that is working, so the dock says which it is.
        toneCoverage: toneCoverage(readTones(TONE_RECORD) || new Map()),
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
        // The deleted photo's manual frame is dead weight (and the map would
        // otherwise grow forever with names that can never match a file again).
        const saved = readSettings()
        if (saved.frameOverrides && body.file in saved.frameOverrides) {
          const next = { ...saved.frameOverrides }
          delete next[body.file]
          writeSettings({ frameOverrides: next })
        }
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
      const url = req.url || ''
      const queryAt = url.indexOf('?')
      const name = decodeURIComponent(url.slice(IMAGE_PREFIX.length + 1, queryAt < 0 ? undefined : queryAt))
      // `?c=` asks for the screen-sized copy for that window shape. Absent, it is
      // a plain original — which is also every request from a client older than
      // this route, and the fallback when anything about a copy fails.
      const want = queryAt < 0 ? null : parseDisplayQuery(new URLSearchParams(url.slice(queryAt + 1)).get('c'))
      if (!want) { serveFile(req, res, USED, name); return }
      serveDisplay(req, res, name, want).catch(() => {
        try { serveFile(req, res, USED, name) } catch (err) { /* already served or gone */ }
      })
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
      const record = faceRecord()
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
