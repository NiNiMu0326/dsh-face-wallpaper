/**
 * The face record — reading, writing and keeping it honest.
 *
 * Separate from `faces.js`, which owns the detector, because the plugin's host
 * half needs the record and must NOT drag a neural network into the web server:
 * this module touches nothing but the filesystem.
 *
 * The file is `assets/photos/used/faces.json`, and its shape is documented in
 * `faces.js`. What matters here is the invariant it is kept under:
 *
 *   an entry exists  <=>  its image is in `used/` (being served)
 *                    or   its image is in `raw/` (queued, detection worth keeping)
 *
 * `reconcile` enforces it in both directions, and the two failure modes it
 * prevents are exactly the ones a user hits: a photo that is served but has no
 * known face (so nothing can frame it), and a record that describes a photo which
 * is no longer anywhere.
 */
import fs from 'node:fs'
import path from 'node:path'
import { RAW, USED, NO_USED, isPhoto } from './paths.js'

/**
 * Bump when a detection would come out different: another model, another input
 * resolution, tiling on or off. Entries written by an older version are treated
 * as missing and detected again.
 */
export const RECORD_VERSION = 4

/** Read the record. Anything unreadable yields an empty one, never an error. */
export function readRecord(file) {
  const map = new Map()
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const photos = raw && typeof raw.photos === 'object' && raw.photos !== null ? raw.photos : {}
    for (const [name, entry] of Object.entries(photos)) {
      if (entry && typeof entry === 'object') map.set(name, entry)
    }
  } catch (err) { /* a missing or half-written file is simply an empty record */ }
  return map
}

/** Write the record atomically, so a reader never sees half of it. */
export function writeRecord(file, map) {
  const photos = {}
  // Sorted, so a diff between two runs shows what actually changed.
  for (const name of [...map.keys()].sort()) photos[name] = map.get(name)
  const body = JSON.stringify({ version: RECORD_VERSION, generatedAt: new Date().toISOString(), photos }, null, 2)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, file)
}

/** Whether a stored entry still describes this file as it is on disk. */
export function entryIsFresh(entry, stat) {
  return Boolean(entry) &&
    entry.v === RECORD_VERSION &&
    entry.size === stat.size &&
    entry.mtimeMs === Math.round(stat.mtimeMs)
}

/**
 * Bring the record and the folders back into agreement.
 *
 *   entry with no image anywhere   -> dropped
 *   entry for a rejected image     -> dropped (a record belongs to a servable image)
 *   image in used/ with no entry   -> moved back to raw/ to be processed
 *
 * Returns what it did, so a run can report it instead of quietly rearranging the
 * user's folders.
 */
export function reconcile(record, dirs = { raw: RAW, used: USED, noUsed: NO_USED }) {
  const result = { requeued: [], dropped: [], orphaned: [] }
  // Photos only. The record itself lives in `used/`, so a listing that returns
  // every file reports `faces.json` as a photo with no entry — and then moves the
  // record into `raw/`, leaving the plugin with nothing to frame from until the
  // run happens to write a new one at the end.
  const list = (dir) => {
    try { return fs.readdirSync(dir).filter(isPhoto) } catch (err) { return [] }
  }
  const inRaw = new Set(list(dirs.raw))
  const inUsed = new Set(list(dirs.used))
  const inNoUsed = new Set(list(dirs.noUsed))

  for (const name of inUsed) {
    if (!record.has(name)) result.requeued.push(name)
  }
  for (const name of record.keys()) {
    if (inUsed.has(name)) continue
    if (inRaw.has(name)) continue            // queued: its detection is worth keeping
    if (!inNoUsed.has(name)) result.orphaned.push(name)
    result.dropped.push(name)
  }

  for (const name of result.requeued) {
    try {
      fs.renameSync(path.join(dirs.used, name), path.join(dirs.raw, name))
      record.delete(name)
    } catch (err) { /* leave it where it is; the next run tries again */ }
  }
  for (const name of result.dropped) record.delete(name)
  return result
}

/**
 * Turn a detection into a record row.
 *
 * The stamp — version, size, mtime — is what lets a later run tell whether this
 * detection still describes the file on disk, so it is written here, next to the
 * check that reads it, rather than by whichever caller happens to have them.
 */
export function recordEntry(stat, found) {
  return {
    v: RECORD_VERSION,
    size: stat.size,
    mtimeMs: Math.round(stat.mtimeMs),
    width: found.width,
    height: found.height,
    faces: found.faces,
    rawFaces: found.rawFaces,
    topScore: found.topScore,
  }
}
