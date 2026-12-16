/**
 * The pipeline: everything in `assets/photos/raw/` is looked at once, then moved
 * into `assets/photos/used/` or `assets/photos/no_used/`.
 *
 * That is the whole model. There is no pool to rescan and no library to rebuild:
 * a photo exists in exactly one folder, and which folder it is in IS the verdict.
 * To re-decide a photo, move it back to `raw/` — its detection is still in the
 * face record, so a rerun costs no detection, only the decision.
 *
 *   node classifier/classify.mjs             the queue, capped at --limit (20)
 *   node classifier/classify.mjs --all       the whole queue
 *   node classifier/classify.mjs --dry-run   decide, report, move nothing
 *   node classifier/classify.mjs --gate-heights 900,1600,2200
 *                                            also reject photos that stop being
 *                                            crisp in a taller window
 *   node classifier/classify.mjs --force-requeue
 *                                            allow a wholesale requeue of used/
 *                                            even when it looks like a lost record
 *
 * ## What "usable" means
 *
 * A wallpaper that covers the window, shows as much of the figure as possible at
 * the smallest magnification that achieves it, and keeps the face out of the
 * middle of the screen (0.40–0.70) where the conversation is. All three are
 * requirements, not preferences; magnification is the only instrument, so a photo
 * that cannot satisfy them at a reasonable zoom is rejected rather than shipped.
 *
 * Before any of that there is a clarity floor: the crop must not have to be
 * ENLARGED past the screen's own density to fill the window. A photo shown at more
 * than 1:1 per PHYSICAL pixel is a photo the browser is stretching, and on a
 * full-screen wallpaper that reads as soft no matter how good the framing is. See
 * CLARITY below and the note on CLARITY_MAX_UPSCALE in lib/geometry.js.
 *
 * The figure's extent is estimated from the detected face, because there is no
 * person detector here. That estimate is the most influential number in the
 * pipeline, and the note on SUBJECT_MODEL below explains why.
 */
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { createDetector } from '../lib/detect.js'
import { detectFaces } from '../lib/faces.js'
import { entryIsFresh, readRecord, writeRecord, reconcile, recordEntry, requeueLooksLikeDataLoss } from '../lib/record.js'
import { solveSubjectCrop, coverScale, faceIoU, KEEPOUT, FACE_CLEARANCE, REFERENCE_DPR, MAX_SCALE, cssClarityFor } from '../lib/geometry.js'
import { ROOT, RAW, USED, NO_USED, PREVIEWS, FACE_RECORD, REPORT, REJECT_LOG, isPhoto } from '../lib/paths.js'

const args = process.argv.slice(2)
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d }
/**
 * `--all` works through the whole queue instead of a sample.
 *
 * A sample strides through the queue so a quick look sees the mix of what was
 * dropped in; `--all` sets the stride to one and takes everything.
 */
const ALL = args.includes('--all')
const LIMIT = ALL ? Infinity : Number(opt('--limit', '20'))
const DRY = args.includes('--dry-run')
/**
 * Take the whole of `used/` back to the queue even when that looks like a lost
 * record rather than a lost run (see requeueLooksLikeDataLoss).
 *
 * The refusal it overrides exists because the destructive reading of "no entry
 * for this photo" is unrecoverable in one run; this flag is the escape hatch for
 * the case where the user really does want everything re-detected.
 */
const FORCE_REQUEUE = args.includes('--force-requeue')

const [VW, VH] = opt('--viewport', '1528x680').split('x').map(Number)
const VIEWPORT = { width: VW, height: VH }

/**
 * Extra window heights a photo must also survive, at the same width — empty by
 * default, so filing behaviour does not change unless asked. See the note where
 * they are used: `--gate-heights 780` files only what stays crisp at 780 CSS tall.
 */
const GATE_HEIGHTS = (opt('--gate-heights', '') || '')
  .split(',').map((s) => Number(s.trim())).filter((h) => h > 0 && h !== VH)

/** Below this a detected face is not worth framing. */
const MIN_SCORE = 0.7
// MAX_SCALE comes from geometry.js: it is the solver's ceiling, and the
// clarity-gate script re-decides by the same number.

/**
 * The clarity gate: the largest enlargement a wallpaper may be painted at.
 *
 * A photo whose crop has to be ENLARGED is not shown as it was taken — the browser
 * stretches it, and on a full-screen wallpaper that softness is the first thing
 * the eye finds. The gate is applied to the scale finally shipped, which is the one
 * the framing chose, so magnification spent to push a face out of the middle band
 * counts against it too. That matters: of the 284 photos a real library needed it
 * for, 223 were sharp and only 4 were short of pixels.
 *
 * The limit is the display density. CLARITY_MAX_UPSCALE records it as the rule it
 * really is — one source pixel per physical pixel — for this panel: 1920x1080
 * driven at 125%, so the browser paints 1.25 physical pixels per CSS pixel. The
 * solver works in CSS pixels, so its ceiling is the RECIPROCAL of the density and
 * not the density itself: 0.80x here, meaning a 1528-wide window may show at most
 * 1910 source pixels across it. Passing the constant in raw is the bug this
 * replaced — it allowed S=1.25, which is 1.5625 physical pixels per source pixel
 * on this panel. The conversion lives in lib/geometry.js (cssClarityFor); set
 * CLARITY = 0 to file such photos in `used/` again, the pre-gate behaviour.
 */
const CLARITY = cssClarityFor(REFERENCE_DPR)

/**
 * How the body is estimated from the face box.
 *
 * The face is the only thing detected; everything else is inferred, and this is
 * the inference. `down: 2.6` is the load-bearing number: a head is roughly a
 * seventh of a standing figure, so a box one face-height tall reaches the hips
 * and 2.6 face-heights below the face covers the rest. Guessing short crops the
 * figure at the waist and makes "is the figure complete" unanswerable; guessing long
 * drags in the floor and pushes the magnification up. It was fitted against the
 * labelled previews and is the first thing to revisit if a new kind of photo
 * comes out composed wrongly.
 */
const SUBJECT_MODEL = { up: 0.6, down: 2.6, side: 1.3 }

/** A face smaller than this share of the frame is a speck in a landscape. */
const MIN_FACE_FRAC = 0.04
/** …and larger than this is a close-up that cannot be moved off the middle. */
const MAX_FACE_FRAC = 0.35
/** More distinct faces than this reads as a crowd, not a portrait. */
const MAX_FACES = 6
/** How far inside the window every landmark must fall. @see the check in evaluate */
const LANDMARK_MARGIN = 0.005
/** The floor below any photograph: black AND flat means there is no picture. */
const BLANK_MEAN = 6
const BLANK_STDEV = 6

const log = (...a) => console.log(...a)

/** Expand a face box into the estimated extent of the whole figure. */
function subjectFromFace(face, imgW, imgH) {
  const padX = face.w * SUBJECT_MODEL.side
  const padUp = face.h * SUBJECT_MODEL.up
  const padDown = face.h * SUBJECT_MODEL.down
  return {
    imgW, imgH,
    px0: Math.max(0, face.x - padX),
    px1: Math.min(imgW, face.x + face.w + padX),
    py0: Math.max(0, face.y - padUp),
    py1: Math.min(imgH, face.y + face.h + padDown),
    face,
  }
}

/**
 * Read a photo into memory for sharp.
 *
 * sharp is handed bytes, never a path: an input opened from a path can stay open
 * inside libvips, and a descriptor this process holds is a file that can be
 * neither moved nor deleted. That is precisely how 15 photos ended up filed in
 * `no_used/` and still sitting in `raw/` at the same time.
 */
const readImage = (file) => fs.promises.readFile(file)

/**
 * Label the verdict onto a thumbnail: the detected face and its five landmarks
 * (red), the estimated figure extent (orange), the forbidden middle band (cyan)
 * and the delivered crop (green dashed). This is what makes a verdict auditable
 * by eye instead of trusted.
 *
 * The cyan band is drawn where it really falls. The band is the middle of the
 * SCREEN and this thumbnail shows the whole photo, so the two only line up
 * through the crop — it is painted inside the crop rectangle, at the crop's own
 * 0.40–0.70, with the crop outline on top of it.
 */
async function writePreview(srcPath, destPath, face, subject, crop) {
  const source = await readImage(srcPath)
  const base = await sharp(source).resize({ width: 640 }).jpeg({ quality: 82 }).toBuffer({ resolveWithObject: true })
  const W = base.info.width, H = base.info.height
  const scale = W / (await sharp(source).metadata()).width

  const m = []
  if (face) {
    m.push(`<rect x="${(face.x * scale).toFixed(1)}" y="${(face.y * scale).toFixed(1)}" width="${(face.w * scale).toFixed(1)}" height="${(face.h * scale).toFixed(1)}" fill="none" stroke="#ff2d55" stroke-width="3"/>`)
    if (Array.isArray(face.kps)) {
      for (const [kx, ky] of face.kps) {
        m.push(`<circle cx="${(kx * scale).toFixed(1)}" cy="${(ky * scale).toFixed(1)}" r="4" fill="#ff2d55"/>`)
      }
    }
  }
  if (subject) {
    m.push(`<rect x="${(subject.px0 * scale).toFixed(1)}" y="${(subject.py0 * scale).toFixed(1)}" width="${((subject.px1 - subject.px0) * scale).toFixed(1)}" height="${((subject.py1 - subject.py0) * scale).toFixed(1)}" fill="none" stroke="#ff9500" stroke-width="2" stroke-dasharray="6 4"/>`)
  }
  if (crop) {
    const bx = (crop.x + KEEPOUT.left * crop.w) * scale
    const bw = (KEEPOUT.right - KEEPOUT.left) * crop.w * scale
    m.push(`<rect x="${bx.toFixed(1)}" y="${(crop.y * scale).toFixed(1)}" width="${bw.toFixed(1)}" height="${(crop.h * scale).toFixed(1)}" fill="#00e5ff" fill-opacity="0.18" stroke="#00e5ff" stroke-width="1"/>`)
    m.push(`<rect x="${(crop.x * scale).toFixed(1)}" y="${(crop.y * scale).toFixed(1)}" width="${(crop.w * scale).toFixed(1)}" height="${(crop.h * scale).toFixed(1)}" fill="none" stroke="#39ff14" stroke-width="3" stroke-dasharray="10 6"/>`)
  }
  const svg = Buffer.from(`<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${m.join('')}</svg>`)
  fs.mkdirSync(path.dirname(destPath), { recursive: true })
  await sharp(base.data).composite([{ input: svg, top: 0, left: 0 }]).jpeg({ quality: 80 }).toFile(destPath)
}

/**
 * Decide one photo, and say why.
 *
 * @param {string} srcPath   the file in `raw/`
 * @param {object} recorded  its entry in the face record, when there is one
 * @param {object} det       the detector session
 */
async function evaluate(srcPath, recorded, det) {
  const stat = fs.statSync(srcPath)
  const started = Date.now()
  const cached = entryIsFresh(recorded, stat)
  const found = cached
    ? {
      width: recorded.width,
      height: recorded.height,
      faces: recorded.faces,
      rawFaces: recorded.rawFaces ?? recorded.faces.length,
      topScore: recorded.topScore ?? (recorded.faces.length ? recorded.faces[0].score : 0),
    }
    : await detectFaces(det, srcPath)

  const imgW = found.width
  const imgH = found.height
  const faces = found.faces
  const topScore = found.topScore
  const detection = { ...recordEntry(stat, found), cached, ms: cached ? 0 : Date.now() - started }

  const solid = []
  for (const f of faces.slice().sort((a, b) => b.score - a.score)) {
    if (f.score < MIN_SCORE) break
    if (solid.some((k) => faceIoU(k, f) > 0.35)) continue
    solid.push(f)
  }

  const base = { file: path.basename(srcPath), width: imgW, height: imgH, bytes: stat.size, faces: solid.length, rawFaces: found.rawFaces, topScore }
  const reasons = []
  const notes = []
  const cover = coverScale(imgW, imgH, VIEWPORT.width, VIEWPORT.height)

  if (solid.length === 0) {
    reasons.push({ code: 'no-face', detail: found.rawFaces ? `best of ${found.rawFaces} raw detections scored ${topScore.toFixed(2)}, below ${MIN_SCORE}` : 'no detection at all' })
    return { ...base, verdict: 'reject', reasons, notes, coverScale: cover, face: null, subject: null, crop: null, detection }
  }

  // Frame her, not the crowd: take the largest face, and treat a big second face
  // as a group shot rather than a portrait.
  const primary = solid.slice().sort((a, b) => b.w * b.h - a.w * a.h)[0]
  const faceFrac = primary.w / imgW
  if (solid.length > MAX_FACES) reasons.push({ code: 'crowd', detail: `${solid.length} distinct faces` })
  if (faceFrac < MIN_FACE_FRAC) reasons.push({ code: 'face-too-small', detail: `face ${(faceFrac * 100).toFixed(1)}% of frame width` })
  if (faceFrac > MAX_FACE_FRAC) reasons.push({ code: 'face-too-large', detail: `face ${(faceFrac * 100).toFixed(1)}% of frame width` })

  const subject = subjectFromFace(primary, imgW, imgH)
  const crop = solveSubjectCrop(subject, VIEWPORT, { maxScale: MAX_SCALE, clarity: CLARITY, keepout: KEEPOUT })

  /**
   * The same photo judged at the TALLEST window the library is being filed for.
   *
   * A taller window needs a larger scale for the same photo, so a photo can be
   * crisp at the reference viewport and soft on the very same screen once the
   * browser chrome is out of the way. That is not a contradiction, it is two
   * windows — but a library filed at one height and served at another looks like it
   * shrinks by itself, because the plugin drops whatever the gate refuses.
   *
   * Off by default, and deliberately: the strict reading is ~0.5% of a real library
   * (12 of 2462 photos here), so switching it on by default would delete those on
   * the next run without anyone asking. `--gate-heights 780` opts in; run it first
   * with `--dry-run` to see what it would cost.
   *
   * The reference viewport still decides the crop that gets STORED. This is a bar to
   * clear, not a second composition.
   */
  if (crop.ok) {
    for (const height of GATE_HEIGHTS) {
      const at = solveSubjectCrop(subject, { width: VIEWPORT.width, height }, { maxScale: MAX_SCALE, clarity: CLARITY, keepout: KEEPOUT })
      if (at.ok) continue
      // A failed solve carries only a reason — the `too-soft` returns leave before
      // any scale is chosen, so there is no `coverScale` on the object to read.
      // The number wanted here is the covering scale of THIS window, which is a
      // property of the photo and the height alone, so compute it rather than
      // reaching for a field that was never set. (Reading `at.coverScale` threw a
      // TypeError out of evaluate — outside every try/catch — and aborted the whole
      // run, on exactly the photos this gate exists to find.)
      const atCover = at.coverScale ?? coverScale(imgW, imgH, VIEWPORT.width, height)
      reasons.push({
        code: at.reason,
        detail: at.reason === 'too-soft'
          ? `crisp at ${VIEWPORT.height} CSS tall but not at ${height}: covering that window needs ${atCover.toFixed(3)}x, over the ${CLARITY.toFixed(2)}x ceiling`
          : `${at.reason} at ${VIEWPORT.width}x${height}`,
      })
      break
    }
  } else {
    // The two size failures read differently on purpose: one says the window
    // cannot be covered at all inside MAX_SCALE, the other says it can be covered
    // but only by enlarging the photo past CLARITY — never "no scale covers the
    // window" for a photo the solver never got as far as framing.
    const detail = crop.reason === 'too-soft'
      ? `covering this window needs ${cover.toFixed(2)}x at least (${imgW}x${imgH} source); the ceiling is ${CLARITY.toFixed(2)}x`
      : crop.reason === 'source-too-small'
        ? `no scale covers the window within ${MAX_SCALE}x`
        : `no scale covers the window and clears the middle band within ${MAX_SCALE}x`
    reasons.push({ code: crop.reason, detail })
  }

  if (crop.ok) {
    // `crop.side` is null for a crop placed from the subject's outline with no
    // usable face — the solver names the side it aimed at, and there was none.
    const aimed = crop.side ? ` on the ${crop.side}` : ' with no face to aim at'
    notes.push({
      code: 'framed',
      detail: `figure spans x=${crop.subjectOnScreen.lo.toFixed(3)}–${crop.subjectOnScreen.hi.toFixed(3)} (${(crop.shownFracW * 100).toFixed(0)}% of its width shown), S=${crop.scale.toFixed(3)}${aimed}, ${crop.wastedZoom <= 1e-6 ? 'no magnification beyond cover' : `+${crop.wastedZoom.toFixed(3)} over cover`}`,
    })
    if (crop.wastedZoom > 1e-6 && crop.scale >= MAX_SCALE - 1e-9) {
      reasons.push({ code: 'at-scale-ceiling', detail: `needed ${crop.scale.toFixed(3)}x, the configured ceiling` })
    }

    /**
     * All five landmarks have to be inside the window.
     *
     * A face near an edge gets cut by the crop, and with it the eyes, the nose or
     * a mouth corner. A face with one eye on screen is not a subject, it is a
     * portrait sliced by the window. The count is reported so that "3/5" says what
     * happened; MARGIN pulls the test a hair inside the edge, since a landmark
     * exactly on the boundary is half a dot of eyebrow at best.
     */
    const placed = crop.faceKpsOnScreen
    const inside = Array.isArray(placed)
      ? placed.filter(([x, y]) => x >= LANDMARK_MARGIN && x <= 1 - LANDMARK_MARGIN && y >= LANDMARK_MARGIN && y <= 1 - LANDMARK_MARGIN).length
      : 0
    if (inside < 5) reasons.push({ code: 'face-out-of-frame', detail: `${inside}/5 landmarks inside the window` })

    /**
     * The requirement all the others serve: the face is not behind the text.
     *
     * The solver reaches for this with magnification and usually gets it, but when
     * the band cannot be cleared within the zoom cap it falls back to placing the
     * FIGURE as well as it can and still reports success. So the outcome has to be
     * tested rather than inferred from the fact that a crop came back at all. What
     * is tested is the same point the solver aims at (FACE_CLEARANCE across the
     * face box), so the audit and the solver cannot disagree about what "cleared"
     * means.
     */
    const fb = crop.faceBoxOnScreen
    if (fb) {
      const clear = fb.left + (fb.right - fb.left) * FACE_CLEARANCE
      if (clear > KEEPOUT.left && clear < KEEPOUT.right) {
        reasons.push({ code: 'face-in-band', detail: `the face lands at ${clear.toFixed(3)}, inside ${KEEPOUT.left}–${KEEPOUT.right}` })
      }
    }

    // …and the frame has to contain a picture. Not a taste judgement about dark
    // photos — concerts are dark and those frames are the point. This is
    // the floor below any photograph: a file that decodes to a flat black
    // rectangle, which is what a truncated download becomes.
    try {
      const c = crop.crop
      const box = {
        left: Math.max(0, Math.round(c.x)), top: Math.max(0, Math.round(c.y)),
        width: Math.max(1, Math.round(c.w)), height: Math.max(1, Math.round(c.h)),
      }
      const stats = await sharp(await readImage(srcPath)).extract(box).stats()
      const [r, g, b] = stats.channels.map((ch) => ch.mean)
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
      const sd = Math.max(...stats.channels.map((ch) => ch.stdev))
      if (lum < BLANK_MEAN && sd < BLANK_STDEV) {
        reasons.push({ code: 'blank-frame', detail: `the crop is flat black (mean ${lum.toFixed(1)}, sd ${sd.toFixed(1)})` })
      }
    } catch (err) { /* an unreadable file is caught by the checks above */ }
  }

  return {
    ...base,
    verdict: reasons.length ? 'reject' : 'keep',
    reasons, notes,
    coverScale: cover,
    faceFrac,
    faceScore: primary.score,
    face: primary,
    subject,
    crop: crop.ok ? crop : null,
    detection,
  }
}

/** How many times a locked file is retried, and how long between attempts. */
const MOVE_RETRIES = 4
const MOVE_RETRY_MS = 250

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** A few attempts at one delete: whatever blocks a rename blocks this too. */
async function removeFile(file) {
  for (let attempt = 0; attempt < MOVE_RETRIES; attempt++) {
    try {
      fs.rmSync(file, { force: true })
      return true
    } catch (err) {
      await sleep(MOVE_RETRY_MS)
    }
  }
  return false
}

/**
 * Whether the queue file and the filed one are the same photo.
 *
 * Size and mtime, because that is what a copy preserves — and the test for "an
 * earlier run already filed this one and could not drop the queue entry".
 */
function sameFile(a, b) {
  try {
    const sa = fs.statSync(a)
    const sb = fs.statSync(b)
    return sa.size === sb.size && Math.round(sa.mtimeMs) === Math.round(sb.mtimeMs)
  } catch (err) {
    return false
  }
}

/**
 * Names sitting in more than one folder — the one invariant the layout must keep.
 *
 * 5600 photos went through this pipeline before anyone noticed 15 of them were in
 * both `raw/` and `no_used/`: the run reported them as "left in the queue", which
 * was true and told nobody that they had also been filed. Checking is three
 * readdirs; not checking cost a duplicate per locked file.
 */
function duplicates() {
  const seen = new Map()
  for (const dir of [USED, NO_USED, RAW]) {
    let names = []
    try { names = fs.readdirSync(dir).filter(isPhoto) } catch (err) { continue }
    for (const name of names) seen.set(name, (seen.get(name) || 0) + 1)
  }
  return [...seen].filter(([, n]) => n > 1)
}

/**
 * Move a photo out of the queue and into its verdict folder.
 *
 * A rename, not a copy: the queue is on the same volume by construction, and the
 * whole point of the layout is that a photo lives in exactly one place.
 *
 * A scanner that has just read a file holds it against deletion for a moment, so
 * a refused rename is retried; if the lock will not clear, the move is downgraded
 * to copy-then-delete. Every path here ends with ONE copy of the photo, because
 * the failure this replaces was silent: the copy succeeded, the delete was
 * refused, both were left behind — and the photo was served while still sitting
 * in the queue.
 */
async function fileVerdict(srcPath, destDir) {
  const name = path.basename(srcPath)
  const dest = path.join(destDir, name)
  if (!fs.existsSync(srcPath)) return { dest, filed: true, note: 'already moved' }

  // One photo, one folder: a copy of the same photo in the OTHER verdict folder is
  // a leftover, and it goes. Only when it is provably the same photo, so a
  // same-named stranger is left alone — `duplicates` reports it at the end.
  const stale = path.join(destDir === USED ? NO_USED : USED, name)
  if (sameFile(srcPath, stale)) await removeFile(stale)

  // Filed by an earlier run, with its queue entry left behind: dropping the queue
  // copy is all that is left to do.
  if (sameFile(srcPath, dest)) {
    return (await removeFile(srcPath))
      ? { dest, filed: true, note: 'already filed, queue copy removed' }
      : { dest, filed: true, note: 'FILED TWICE — the queue copy could not be removed' }
  }

  for (let attempt = 0; attempt < MOVE_RETRIES; attempt++) {
    try {
      fs.renameSync(srcPath, dest)
      return { dest, filed: true }
    } catch (err) {
      await sleep(MOVE_RETRY_MS)
    }
  }

  try {
    fs.copyFileSync(srcPath, dest)
  } catch (err) {
    return { dest, filed: false, note: 'left in the queue (' + err.code + ')' }
  }
  if (await removeFile(srcPath)) return { dest, filed: true, note: 'copied' }
  // The copy is the one that has to go: two of them is the state this layout must
  // never be in, and the queue is where the next run looks for the photo anyway.
  return (await removeFile(dest))
    ? { dest, filed: false, note: 'left in the queue (the source could not be removed)' }
    : { dest, filed: false, note: 'FILED TWICE — neither copy could be removed' }
}

async function main() {
  for (const dir of [RAW, USED, NO_USED, PREVIEWS]) fs.mkdirSync(dir, { recursive: true })

  const record = readRecord(FACE_RECORD)
  // `readRecord` returns null when the file is there but cannot be read as a
  // record. Reconciling on that would treat every photo in used/ as unrecognised
  // and move the whole library back into raw/ — the one failure in this project
  // that is worse than refusing to run.
  if (record === null) {
    log(`REFUSING TO RUN: ${path.relative(ROOT, FACE_RECORD)} exists but could not be parsed.`)
    log('  Every photo in used/ would look unrecognised and be moved back to raw/.')
    log('  Inspect it, or delete it to rebuild the record from scratch (all photos')
    log('  then count as unclassified and will be detected again).')
    process.exitCode = 1
    return
  }
  const known = record.size

  // The record and the folders are brought back into agreement before anything
  // else looks at them — see reconcile() for the three cases it handles.
  //
  // TWO calls, and the order between them is the whole value of the guard below.
  // The first is a PLAN (`apply: false`): it computes the requeue list and moves
  // nothing, so the data-loss check gets to judge the requeue while it is still
  // just a list. Only a plan that survives is applied.
  //
  // Asking after the fact — which is what this did — meant the guard reported
  // "Nothing was moved" about a `used/` that `reconcile` had already emptied, and
  // the library had to be re-detected in full to get it back. The guard was never
  // wrong about the verdict; it was answering one call too late to matter.
  //
  // --dry-run stops at the plan, which is what the flag promises: the report
  // describes the drift, and nothing acts on it.
  const usedCount = fs.readdirSync(USED).filter(isPhoto).length
  const plan = reconcile(record, undefined, { apply: false })
  const lostRecord = plan.requeued.length > 0 && requeueLooksLikeDataLoss(plan.requeued.length, usedCount)
  if (DRY) {
    if (plan.requeued.length) log(`[dry run] ${plan.requeued.length} photo(s) in used/ have no record entry and would be moved back to raw/`)
    if (lostRecord && !FORCE_REQUEUE) log('  …and a real run would REFUSE to do it: that many at once reads as a lost record, not a lost run')
  }
  if (lostRecord && !FORCE_REQUEUE) {
    log(`REFUSING: ${plan.requeued.length} of ${usedCount} photos in used/ have no record entry.`)
    log('  That many at once is a lost record, not a lost run — moving them would')
    log('  empty the folder the plugin serves from. Nothing was moved. Re-run with')
    log(`  --force-requeue if you really want them re-processed.`)
    process.exitCode = 1
    return
  }
  const fixed = DRY
    ? { requeued: [], dropped: [], orphaned: [], failed: [], skipped: true }
    : reconcile(record)
  if (fixed.requeued.length) log(`no face record for ${fixed.requeued.length} photo(s) in used/: moved back to raw/ to be processed`)
  if (fixed.failed && fixed.failed.length) log(`could not move ${fixed.failed.length} of them back to raw/ (${fixed.failed.map((f) => f.code).join(', ')}); they stay in used/ and will be retried next run`)
  if (fixed.dropped.length) log(`dropped ${fixed.dropped.length} stale record entr(ies), ${fixed.orphaned.length} of them with no image at all`)

  const queue = fs.readdirSync(RAW).filter(isPhoto).sort()
  const count = (dir) => fs.readdirSync(dir).filter(isPhoto).length
  if (!queue.length) {
    log(`nothing to do: ${path.relative(ROOT, RAW)} is empty`)
    if (!DRY && (record.size !== known || fixed.requeued.length || fixed.dropped.length)) writeRecord(FACE_RECORD, record)
    log(`  used/ ${count(USED)}   no_used/ ${count(NO_USED)}   record ${record.size}`)
    return
  }

  const step = Math.max(1, Math.floor(queue.length / LIMIT))
  const batch = []
  for (let i = 0; i < queue.length && batch.length < LIMIT; i += step) batch.push(queue[i])

  log(`queue ${queue.length} in ${path.relative(ROOT, RAW)}; taking ${batch.length}${ALL ? '' : ` (every ${step})`}`)
  log(`viewport ${VIEWPORT.width}x${VIEWPORT.height}; keep-out band ${KEEPOUT.left}–${KEEPOUT.right}; figure model up=${SUBJECT_MODEL.up} down=${SUBJECT_MODEL.down} side=${SUBJECT_MODEL.side}; max scale ${MAX_SCALE}; clarity ceiling ${CLARITY.toFixed(2)}x CSS at density ${REFERENCE_DPR} (1:1 physical)`)
  log(`record: ${record.size} entries before this run${DRY ? '   [dry run: nothing moved, nothing written]' : ''}\n`)

  const det = await createDetector({ scoreThreshold: MIN_SCORE })
  const rows = []
  let kept = 0
  let fresh = 0
  let detectMs = 0
  let sinceSave = 0
  /** Photos that could not be filed; reported at the end. */
  const failures = []

  for (const file of batch) {
    const srcPath = path.join(RAW, file)
    const t0 = Date.now()
    // The whole per-file body is guarded, not just the filing half. Detecting a
    // photo reads and decodes it, and `raw/` is documented as the folder the user
    // writes to — so an undecodable download, or a file moved out from under the
    // run, is an ordinary event. Uncaught it rejected out of this loop and took
    // the run with it: no report written, up to ten fresh detections discarded,
    // and the photos already filed in that run left in `used/` with no record.
    let r
    try {
      r = await evaluate(srcPath, record.get(file), det)
    } catch (err) {
      log(`SKIP   ${file.slice(0, 30)}  (could not evaluate: ${err.code || err.message})`)
      failures.push(file)
      continue
    }
    rows.push(r)
    if (!r.detection.cached) { fresh++; detectMs += r.detection.ms }

    const tag = r.verdict === 'keep' ? 'KEEP  ' : 'reject'
    const detail = r.reasons.map((x) => x.code).join(',') || 'ok'
    const faceInfo = r.faceFrac === undefined ? '' : ` face=${(r.faceFrac * 100).toFixed(0)}%w`
    const cropInfo = r.crop ? `  xspan=${r.crop.subjectOnScreen.lo.toFixed(2)}-${r.crop.subjectOnScreen.hi.toFixed(2)} S=${r.crop.scale.toFixed(2)}` : ''
    log(`${tag} ${file.slice(0, 30)}  ${(r.width / r.height).toFixed(2)} faces=${r.faces} top=${r.topScore.toFixed(2)}${faceInfo}  ${Date.now() - t0}ms  ${detail}${cropInfo}`)

    if (!DRY) {
      let moved
      try {
        moved = await fileVerdict(srcPath, r.verdict === 'keep' ? USED : NO_USED)
      } catch (err) {
        // One unreadable or unmovable photo is not a reason to abandon the queue:
        // it is reported, left where it is, and picked up by the next run.
        log(`       (could not file this one: ${err.code || err.message})`)
        failures.push(file)
        continue
      }
      if (moved.note) log(`       (${moved.note})`)
      // Nothing was filed, so there is no photo to draw a preview from — and the
      // next run will classify it again anyway.
      if (!moved.filed) { failures.push(file); continue }
      // The photo is IN ITS VERDICT FOLDER from here on, so the record has to
      // follow it whatever happens to the thumbnail. This used to sit in the same
      // try, and a locked or unreadable PREVIEWS/<file> — a thumbnail the user has
      // open to look at, which is what previews are for — skipped the record
      // update for a photo that had already been moved. A keep then landed in
      // used/ with no entry, which drops it from the manifest: it silently stopped
      // being a wallpaper, and reconcile moved it back to raw/ on the next run.
      try {
        await writePreview(moved.dest, path.join(PREVIEWS, file), r.face, r.subject, r.crop ? r.crop.crop : null)
      } catch (err) {
        log(`       (filed, but could not write its preview: ${err.code || err.message})`)
      }
    }

    if (r.verdict === 'keep') {
      // Kept: it is in used/, and this detection is what the plugin frames from.
      record.set(file, { ...r.detection, subject: r.subject, face: r.face })
      kept++
    } else {
      // Rejected: it is in no_used/, where a record means nothing — and dropping
      // it keeps the file bounded by what can actually be shown.
      record.delete(file)
    }

    // Written as we go: a detection costs seconds, and a run stopped with Ctrl-C
    // should still have paid for the ones it finished.
    if (!DRY && fresh - sinceSave >= 10) { writeRecord(FACE_RECORD, record); sinceSave = fresh }
  }

  if (!DRY) writeRecord(FACE_RECORD, record)

  const rejected = rows.filter((r) => r.verdict === 'reject')
  const byReason = {}
  for (const r of rejected) for (const x of r.reasons) byReason[x.code] = (byReason[x.code] || 0) + 1
  const keptRows = rows.filter((r) => r.verdict === 'keep')

  const report = {
    generatedAt: new Date().toISOString(),
    viewport: VIEWPORT, keepout: KEEPOUT, clearance: FACE_CLEARANCE, subjectModel: SUBJECT_MODEL, maxScale: MAX_SCALE,
    // The ceiling in both forms, because they are different numbers and a report
    // carrying only one cannot be read back: `clarity` is what the solver was given
    // (a cap in CSS pixels), `clarityPhysical` is the 1:1 line it encodes, and
    // `dpr` is the density that converts between them.
    clarity: CLARITY, clarityPhysical: 1, dpr: REFERENCE_DPR,
    batch: rows.length, kept, rejected: rejected.length, keepRate: rows.length ? +(kept / rows.length).toFixed(3) : 0,
    rejectionsByReason: byReason,
    magnification: keptRows.length
      ? {
        median: +keptRows.map((r) => r.crop.scale).sort((a, b) => a - b)[Math.floor(keptRows.length / 2)].toFixed(3),
        max: +Math.max(...keptRows.map((r) => r.crop.scale)).toFixed(3),
        extraOverCover: keptRows.filter((r) => r.crop.wastedZoom > 1e-6).length,
      }
      : null,
    items: rows.map((r) => ({ file: r.file, verdict: r.verdict, reasons: r.reasons.map((x) => x.code) })),
  }

  if (!DRY) {
    fs.mkdirSync(path.dirname(REPORT), { recursive: true })
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 2), 'utf8')
    fs.writeFileSync(REJECT_LOG, JSON.stringify({
      generatedAt: report.generatedAt,
      viewport: VIEWPORT, keepout: KEEPOUT, subjectModel: SUBJECT_MODEL, maxScale: MAX_SCALE,
      legend: 'red = the detected face and its five landmarks, orange dashed = the estimated figure, cyan = the middle band the conversation sits in, green dashed = the crop that was delivered',
      items: rejected.map((r) => ({
        file: r.file, width: r.width, height: r.height, aspect: +(r.width / r.height).toFixed(3),
        faces: r.faces, rawFaces: r.rawFaces, topScore: +r.topScore.toFixed(3),
        faceFrac: r.faceFrac === undefined ? null : +r.faceFrac.toFixed(4),
        // How much the photo would have had to be enlarged to fill the window.
        // Recorded per rejection so the clarity gate can be re-tuned from the log
        // instead of by re-measuring the library.
        clarity: +coverScale(r.width, r.height, VIEWPORT.width, VIEWPORT.height).toFixed(4),
        subject: r.subject ? { px0: Math.round(r.subject.px0), px1: Math.round(r.subject.px1), py0: Math.round(r.subject.py0), py1: Math.round(r.subject.py1) } : null,
        reasons: r.reasons,
      })),
    }, null, 2), 'utf8')
  }

  log(`\n=== summary ===`)
  log(`  kept ${kept}/${rows.length} (${rows.length ? ((kept / rows.length) * 100).toFixed(0) : 0}%)  rejected ${rejected.length}`)
  for (const [code, n] of Object.entries(byReason).sort((a, b) => b[1] - a[1])) log(`    ${code}: ${n}`)
  if (report.magnification) {
    log(`  magnification: median S=${report.magnification.median}, max S=${report.magnification.max}, needed extra zoom: ${report.magnification.extraOverCover}/${kept}`)
  }
  log(`  detection: ${fresh} run (${(detectMs / 1000).toFixed(1)}s), ${rows.length - fresh} read from ${path.relative(ROOT, FACE_RECORD)}`)
  if (failures.length) log(`  could not be filed, left in the queue: ${failures.length} (${failures.slice(0, 3).join(', ')}${failures.length > 3 ? ', …' : ''})`)
  const dupes = duplicates()
  if (dupes.length) {
    log(`  WARNING: ${dupes.length} photo(s) sit in more than one folder: ${dupes.slice(0, 3).map(([n, c]) => `${n} x${c}`).join(', ')}${dupes.length > 3 ? ', …' : ''}`)
  }
  log(`  used/ ${count(USED)}   no_used/ ${count(NO_USED)}   raw/ ${count(RAW)}   record ${record.size}`)
}

main().catch((e) => { console.error('CLASSIFY FAILED:', e.stack || e.message); process.exit(1) })




