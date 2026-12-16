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

/**
 * Read the record.
 *
 * Returns the map, or null when the file EXISTS but could not be read as a
 * record. That distinction is the whole point of the return type, and it is not
 * defensive pedantry: `reconcile` turns "no entry for this photo" into "move it
 * back to raw/", so an unreadable record that was reported as an empty one would
 * rename every photo in `used/` out of the folder the plugin serves from. A
 * truncated write, a disk error, or a `.tmp` left half-renamed by a second
 * process are all things a "missing or half-written file is simply empty" reading
 * cannot tell apart from a genuinely absent record, and the two need opposite
 * answers. Callers that only want to display something can treat null as empty
 * with `?? new Map()`; `reconcile` must refuse instead.
 */
export function readRecord(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    // ENOENT is a legitimate empty record: no run has written one yet.
    if (err && err.code === 'ENOENT') return new Map()
    return null
  }
  try {
    const raw = JSON.parse(text)
    // SHAPE as well as syntax, and the distinction is the whole point above.
    // `null`, `[]`, `{}` and `{"photos":[]}` all parse perfectly and none of them
    // IS a record; read as an empty one they say "no photo here is known", which
    // is exactly the reading that empties `used/`. Syntax alone let every one of
    // them through, because `typeof [] === 'object'`.
    //
    // A record written by this project always carries a plain-object `photos` —
    // an empty library is `"photos": {}`, which is a legitimate empty record and
    // still reads as one. Anything else is unreadable, not empty.
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const photos = raw.photos
    if (!photos || typeof photos !== 'object' || Array.isArray(photos)) return null
    const map = new Map()
    for (const [name, entry] of Object.entries(photos)) {
      if (entry && typeof entry === 'object') map.set(name, entry)
    }
    return map
  } catch (err) {
    return null
  }
}

/**
 * Write the record atomically, so a reader never sees half of it.
 *
 * The temporary name carries the pid because two writers is a real case, not a
 * hypothetical: `scripts/apply-clarity-gate.mjs --apply` rewrites this same file
 * and can perfectly well be running while the classifier does. With a fixed
 * `faces.json.tmp` they write to ONE path, and the loser's rename installs a file
 * holding a mixture of both documents — which is then unreadable, which is the
 * case readRecord above now refuses rather than acting on.
 *
 * The rename is retried on the transient sharing violations Windows produces
 * when something else (an indexer, a virus scanner, an editor) has the target
 * open. It is the same retry the classifier already uses to move photos, and for
 * the same reason: the operation is the point of the run, and losing it to a
 * momentary lock is not an acceptable outcome.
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
      while (Date.now() < until) { /* brief backoff; the lock is another process's */ }
    }
  }
}

export function writeRecord(file, map) {
  const photos = {}
  // Sorted, so a diff between two runs shows what actually changed.
  for (const name of [...map.keys()].sort()) photos[name] = map.get(name)
  const body = JSON.stringify({ version: RECORD_VERSION, generatedAt: new Date().toISOString(), photos }, null, 2)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, body, 'utf8')
    renameWithRetry(tmp, file)
  } catch (err) {
    // Never leave a stray temporary behind for the next run to trip over.
    try { fs.unlinkSync(tmp) } catch (cleanupErr) { /* already gone */ }
    throw err
  }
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
 *
 * ## `apply: false` — a plan, not an action
 *
 * The two directions are described once, here, and the caller chooses whether to
 * take them. With `apply: false` the same lists come back and NOTHING moves: no
 * rename, no record mutation.
 *
 * That exists because the one decision which has to be taken before any photo
 * moves — "is this requeue a lost record?" (see requeueLooksLikeDataLoss) — is
 * taken FROM these lists. A caller that asked the question after calling this
 * was asking about a `used/` that had already been emptied, and reporting
 * "nothing was moved" about it: the guard was real, its answer arrived one call
 * too late, and the library had to be re-detected to get it back.
 */
export function reconcile(record, dirs = { raw: RAW, used: USED, noUsed: NO_USED }, opts = {}) {
  const apply = opts.apply !== false
  const result = { requeued: [], dropped: [], orphaned: [], failed: [] }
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

  // Everything the caller needs to decide has now been computed and nothing has
  // been touched. See the note on `apply` above.
  if (!apply) return result

  for (const name of result.requeued) {
    try {
      // The same retry the classifier uses to file a photo. A plain rename here
      // is what the classifier already knows is not enough: on Windows another
      // process holding the file open turns this into EPERM, and the old code
      // swallowed it — while still reporting the photo as moved.
      renameWithRetry(path.join(dirs.used, name), path.join(dirs.raw, name))
      record.delete(name)
    } catch (err) {
      // Leave it where it is and say so, rather than claiming a move that did
      // not happen. `reconcile` returns what it did; the caller prints that.
      result.failed.push({ name, code: (err && err.code) || String(err) })
      result.requeued = result.requeued.filter((n) => n !== name)
    }
  }
  for (const name of result.dropped) record.delete(name)
  return result
}

/**
 * Whether a requeue would move so much of `used/` that it is likelier to be a
 * broken record than a broken folder.
 *
 * Every photo in `used/` being absent from the record has exactly two causes: the
 * record was lost, or nobody has ever classified these photos. The second cannot
 * happen — a photo only reaches `used/` by being filed there by a run that wrote
 * the record — so a wholesale requeue is always the first. Refusing costs one
 * run; proceeding costs the user their library's visibility for as many runs as
 * it takes to re-file everything.
 */
export function requeueLooksLikeDataLoss(requeuedCount, usedCount) {
  if (usedCount < 20) return false          // too small to tell, and cheap to redo
  return requeuedCount > usedCount * 0.5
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
