/**
 * Measuring the library: what `tone.js` says, done with sharp, written down.
 *
 * Kept apart from `tone.js` because that module has to be importable by a test
 * with no images and no native binary, and apart from `index.js` because the
 * plugin's host half must not pull sharp into the web server's module graph
 * unless it is actually going to measure something.
 *
 * ## The sidecar
 *
 * `data/tone.json` — a cache, not a record. `faces.json` says what was DETECTED
 * and belongs to the classifier's invariant; this says what was MEASURED, is
 * rebuildable from the photos alone, and is thrown away wholesale when the
 * measuring changes. Same freshness rule as the face record (version + size +
 * mtime), so an edited photo is re-measured and an untouched one never is.
 *
 * ## Why a whole-library pass is the right shape
 *
 * The alternative — measuring each photo in the browser as the carousel reaches
 * it — cannot answer the question the filter asks, which is "which photos are in
 * this mode", before showing the ones that are not. Measuring lazily would mean
 * painting a photo, deciding it does not belong, and jumping: a visible stutter
 * on every switch, and the whole library downloaded to be discarded.
 *
 * Measured on this machine: 1978 photos, 4 at a time, ~59 s the first time and
 * nothing at all afterwards. Each photo is one `metadata` call alone and then
 * three independent pipelines, one per band — a shared sharp instance across the
 * bands is what made two earlier versions of this return plausible-looking
 * numbers that were wrong.
 */
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { USED, STATE, isPhoto } from './paths.js'
import { KEEPOUT, SAMPLE, coverFrame, toneBandRects, sideMean, toneFromMeans, roundTone } from './tone.js'

/**
 * Bump when a measurement would come out different: another sampling grid,
 * another band weighting, another threshold, another colour space, or a fixed
 * bug in where the bands land.
 *
 * Unlike the face record's version this costs nothing to bump — the whole file
 * is a cache, and invalidation just means the next pass re-measures. It earned
 * its keep immediately: v1 measured a visible region derived from a CENTRED
 * offset instead of the crop's, so every portrait photo in the library was
 * either refused or read from the wrong slice of itself.
 */
export const TONE_VERSION = 2

export const TONE_RECORD = path.join(STATE, 'tone.json')

/**
 * The window every photo is measured against.
 *
 * A fixed reference and NOT the browser's live window, so one stored number can
 * describe a photo for every window it will ever be shown in. The cost is
 * measurable and small: re-solving the same photo's bands at six window shapes
 * moved the ink for 0.0%-4.0% of the library, all of it within a few hundredths
 * of the threshold — photos for which "which ink reads better" has no single
 * right answer anyway. The benefit is that the filter's answer cannot change
 * because a window was dragged.
 */
export const REFERENCE_VIEWPORT = Object.freeze({ width: 1528, height: 680 })

/** Measurements in flight. Four saturates the disk; more only queues. */
export const MEASURE_CONCURRENCY = 4

/** An entry still describes this file as it is on disk. */
export function toneIsFresh(entry, stat) {
  return Boolean(entry) &&
    entry.v === TONE_VERSION &&
    entry.size === stat.size &&
    entry.mtimeMs === Math.round(stat.mtimeMs)
}

/**
 * Read the sidecar.
 *
 * Returns the map, or null when the file EXISTS but could not be read as one —
 * the same distinction `readRecord` draws, and for a milder version of the same
 * reason: treating an unreadable sidecar as an empty one would report every photo
 * as unmeasured, and the modes would quietly stop filtering until a pass refilled
 * it. Null lets the caller say so.
 */
export function readTones(file = TONE_RECORD) {
  if (!file || !fs.existsSync(file)) return new Map()
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const photos = raw.photos
    if (!photos || typeof photos !== 'object' || Array.isArray(photos)) return null
    const map = new Map()
    for (const [name, entry] of Object.entries(photos)) {
      if (!entry || typeof entry !== 'object') continue
      if (typeof entry.tone !== 'number' || !Number.isFinite(entry.tone)) continue
      map.set(name, entry)
    }
    return map
  } catch (err) {
    return null
  }
}

/**
 * Write the sidecar atomically.
 *
 * Same pid-suffixed temporary and Windows rename retry as the face record, and
 * for the same reason: a pass is long enough that a second one, or an editor, or
 * an indexer, can be holding the target when the write lands.
 */
const RENAME_ATTEMPTS = 4

function renameWithRetry(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to)
      return
    } catch (err) {
      const transient = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')
      if (!transient || attempt >= RENAME_ATTEMPTS) throw err
      const until = Date.now() + attempt * 40
      while (Date.now() < until) { /* the lock is another process's, and it is brief */ }
    }
  }
}

export function writeTones(map, file = TONE_RECORD) {
  const photos = {}
  for (const name of [...map.keys()].sort()) photos[name] = map.get(name)
  const body = JSON.stringify({ version: TONE_VERSION, generatedAt: new Date().toISOString(), photos }, null, 2)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, body, 'utf8')
    renameWithRetry(tmp, file)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch (cleanupErr) { /* already gone */ }
    throw err
  }
}

/**
 * The band layout for one photo, in source pixels.
 *
 * The viewport the crops were solved for — the same baseline `manifest()` falls
 * back to when the browser sends nothing — painted to cover it. A caller that
 * already has a solved crop passes that instead, which is how the client reads
 * the same bands off the photo the window is actually showing.
 */
export function bandsFor(width, height, viewport = REFERENCE_VIEWPORT, frame = null) {
  const paint = frame || coverFrame(width, height, viewport.width, viewport.height)
  if (!paint) return null
  return toneBandRects({ imgW: width, imgH: height, scale: paint.scale, offsetX: paint.offsetX, offsetY: paint.offsetY },
    viewport.width, viewport.height, KEEPOUT)
}

/** One band of a photo, averaged onto the 24x24 grid. Null when it holds nothing. */
async function bandMean(file, rect) {
  if (!rect) return null
  const { data } = await sharp(file)
    .extract({ left: rect.left, top: rect.top, width: rect.width, height: rect.height })
    .resize(SAMPLE, SAMPLE, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  let r = 0
  let g = 0
  let b = 0
  for (let i = 0; i < data.length; i += 3) { r += data[i]; g += data[i + 1]; b += data[i + 2] }
  const n = data.length / 3
  if (!(n > 0)) return null
  return { r: r / n, g: g / n, b: b / n }
}

/** One photo's luminance, or throws. */
export async function measureFile(file) {
  // Alone, and finished before a band is read: three concurrent pipelines is the
  // shape that works, a shared instance across them is the shape that lied.
  const meta = await sharp(file).metadata()
  if (!(meta.width > 0) || !(meta.height > 0)) throw new Error('no dimensions')
  const bands = bandsFor(meta.width, meta.height)
  if (!bands) throw new Error('photo is smaller than the sampling bands')
  const [centre, left, right] = await Promise.all([
    bandMean(file, bands.centre),
    bandMean(file, bands.left),
    bandMean(file, bands.right),
  ])
  const tone = toneFromMeans(centre, sideMean(left, right, KEEPOUT))
  if (tone === null) throw new Error('no pixels in any band')
  return tone
}

/**
 * Measure what is missing, and write the sidecar once at the end.
 *
 * ## Failures are per photo, never per run
 *
 * A photo that will not decode keeps whatever it had and is COUNTED, not
 * defaulted. This is the failure that matters: a pass that silently dropped the
 * photos it could not read would leave them with no tone, and a photo with no
 * tone is one the filter cannot place — it would show up in both modes, looking
 * for all the world like a measurement, while actually being an absence.
 *
 * ## Resumable by construction
 *
 * The unit of work is "a photo whose entry is stale", so stopping halfway costs
 * only what was in flight, and a second run picks up where the first stopped.
 * `onProgress` is called with the running total, so a caller can show the number
 * rather than a spinner.
 *
 * `shouldStop` is polled between photos; a pass that is still running after the
 * server is asked to shut down should end rather than hold the process open.
 */
export async function measureMissing(opts = {}) {
  const dir = opts.dir || USED
  const file = opts.record === undefined ? TONE_RECORD : opts.record
  const concurrency = Math.max(1, opts.concurrency || MEASURE_CONCURRENCY)
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {}
  const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : () => false
  const started = Date.now()

  const existing = readTones(file)
  const map = existing || new Map()
  const names = fs.readdirSync(dir).filter(isPhoto).sort()

  // What is already good enough, decided once: a stat per photo, which is three
  // orders of magnitude cheaper than the measurement it avoids.
  const todo = []
  for (const name of names) {
    let stat
    try { stat = fs.statSync(path.join(dir, name)) } catch (err) { continue }
    if (toneIsFresh(map.get(name), stat)) continue
    todo.push({ name, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) })
  }

  const result = {
    total: names.length,
    measured: 0,
    failed: [],
    skipped: names.length - todo.length,
    remaining: todo.length,
    ms: 0,
  }
  if (!todo.length) return result

  let next = 0
  let done = 0
  const run = async () => {
    for (;;) {
      if (shouldStop()) return
      const i = next++
      if (i >= todo.length) return
      const job = todo[i]
      try {
        const tone = await measureFile(path.join(dir, job.name))
        map.set(job.name, { v: TONE_VERSION, size: job.size, mtimeMs: job.mtimeMs, tone: roundTone(tone) })
        result.measured++
      } catch (err) {
        // Keep the old entry if there is one, and say which photo and why.
        result.failed.push({ name: job.name, error: String((err && err.message) || err) })
      }
      done++
      onProgress({ done: done, of: todo.length, name: job.name })
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, run))

  result.remaining = todo.length - result.measured
  result.ms = Date.now() - started
  // Written even when nothing was measured, so a first run with an empty library
  // leaves a valid (empty) file rather than none.
  if (result.measured > 0) writeTones(map, file)
  return result
}

/**
 * The photos the modes cannot place yet, and whether a pass is still needed.
 *
 * The dock shows this: a mode that is filtering 700 of 1978 photos should say so
 * rather than look like it is doing its job.
 */
export function toneCoverage(record, dir = USED) {
  let names = []
  try { names = fs.readdirSync(dir).filter(isPhoto) } catch (err) { return { total: 0, measured: 0, missing: 0 } }
  const map = record || new Map()
  let measured = 0
  for (const name of names) {
    let stat
    try { stat = fs.statSync(path.join(dir, name)) } catch (err) { continue }
    if (toneIsFresh(map.get(name), stat)) measured++
  }
  return { total: names.length, measured: measured, missing: names.length - measured }
}

