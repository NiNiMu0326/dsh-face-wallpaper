/**
 * The face record — `assets/photos/used/faces.json` — and the detection behind it.
 *
 * One file, and the only place a detection is kept. It answers two questions at
 * once: what the plugin needs in order to frame a wallpaper, and what a user
 * needs in order to see why a photo was framed the way it was. Both halves read
 * it; neither recomputes it.
 *
 *     {
 *       "version": 4,
 *       "generatedAt": "2026-…",
 *       "photos": {
 *         "<file>": {
 *           "v": 4, "size": 1234567, "mtimeMs": 1700000000000,
 *           "width": 5464, "height": 8192,
 *           "faces": [ { "score": …, "x": …, "y": …, "w": …, "h": …, "kps": [[x,y] × 5] } ],
 *           "subject": { "px0": …, "px1": …, "py0": …, "py1": … }
 *         }
 *       }
 *     }
 *
 * `faces` are in ORIGINAL image pixels, the five landmarks included — the box is
 * rebuilt from them, and the dock draws them. `subject` is the estimated extent of
 * the whole figure: it is computed here, from the classifier's own model, so that
 * the host can solve a crop for any window without knowing anything about that
 * model.
 *
 * ## What is kept, and for how long
 *
 * An entry lives while its image lives somewhere the pipeline can still pick it
 * up: `used/` (it is being served) or `raw/` (it is queued, and its detection is
 * worth keeping so a rerun does not pay for it twice). Everything else goes — an
 * entry whose image is gone, and one for a photo that was rejected into
 * `no_used/`, since a record only means something next to an image that can be
 * shown. `reconcile` enforces that, and runs at the start of every classifier run.
 *
 * The third case is what makes the record trustworthy: a photo sitting in `used/`
 * with no entry is put BACK into `raw/` to be processed again, rather than served
 * as a wallpaper nothing is known about.
 */
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { createDetector, detect, refineFromLandmarks } from './detect.js'

/** Long edge the whole-image pass runs at, in pixels. */
export const DETECT_LONG_EDGE = 1600
/** Long edge the tiled pass runs at. Higher costs time; faces get bigger. */
export const TILED_LONG_EDGE = 2400
/** Faces kept per photo: far more than any decision needs (the crowd rule fires at six). */
const FACE_KEEP = 12
const round1 = (v) => Math.round(v * 10) / 10

/** Copy a rectangular window out of an interleaved RGB buffer. */
function cropRgb(rgb, w, x, y, cw, ch) {
  const out = new Uint8Array(cw * ch * 3)
  for (let row = 0; row < ch; row++) {
    const from = ((y + row) * w + x) * 3
    out.set(rgb.subarray(from, from + cw * 3), row * cw * 3)
  }
  return out
}

/** Where the tiles of one axis begin: a regular walk plus one flush with the end. */
function axisStarts(len, tile, step) {
  if (len <= tile) return [0]
  const out = []
  for (let p = 0; p + tile < len; p += step) out.push(p)
  out.push(len - tile)
  return out
}

/** Intersection over union, for merging the two detection passes. */
function iou(a, b) {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.w, b.x + b.w)
  const y2 = Math.min(a.y + a.h, b.y + b.h)
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  return inter / (a.w * a.h + b.w * b.h - inter)
}

/**
 * Every face in one image.
 *
 * Two passes, because one cannot cover both ends of the size range. The whole
 * image is downscaled to DETECT_LONG_EDGE and squeezed into the model's fixed
 * 640×640 — that is what answers a face too large for a single tile. Overlapping
 * 640×640 tiles are then scanned AT NATIVE RESOLUTION, which is what answers a
 * small one: on an 8192×5464 original, a face 4% of the frame wide arrives at
 * about 17 px in the first pass and 64 px in the second, and 17 px is where this
 * detector stops being decisive.
 *
 * The best-scoring face is re-boxed from its five landmarks at the end, so what
 * the classifier aims at comes from the points rather than from the detection
 * head's regression.
 */
export async function detectFaces(detector, absPath, opts = {}) {
  // The bytes are read once and sharp is handed a BUFFER, never a path.
  //
  // An input opened from a path stays open inside libvips until it is collected,
  // and a descriptor this process holds is a photo that can be neither moved nor
  // deleted: that is exactly how 15 files ended up filed in `no_used/` and still
  // sitting in the queue, with the run reporting them as "left in the queue"
  // while they were being served. Reading here also saves re-opening the same
  // file for each of the three passes below.
  const source = await fs.promises.readFile(absPath)
  const meta = await sharp(source).metadata()
  const imgW = meta.width
  const imgH = meta.height
  const det = detector || await createDetector({})

  const readAt = async (longEdge) => {
    const scale = Math.min(1, longEdge / Math.max(imgW, imgH))
    const w = Math.max(1, Math.round(imgW * scale))
    const h = Math.max(1, Math.round(imgH * scale))
    const { data, info } = await sharp(source)
      .resize({ width: w, height: h, fit: 'fill' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    return { rgb: new Uint8Array(data), w: info.width, h: info.height, scale }
  }

  const whole = await readAt(opts.wholeEdge ?? DETECT_LONG_EDGE)
  const wholeRes = await detect({ ...det, scoreThreshold: 0, topK: 200 }, whole.rgb, whole.w, whole.h)
  const wholeScale = 1 / whole.scale
  const faces = wholeRes.faces.map((f) => ({
    score: f.score,
    x: f.x * wholeScale, y: f.y * wholeScale, w: f.w * wholeScale, h: f.h * wholeScale,
    kps: f.kps.map(([kx, ky]) => [kx * wholeScale, ky * wholeScale]),
    pass: 'whole',
  }))

  const tiledEdge = opts.tiledEdge ?? TILED_LONG_EDGE
  let tiles = 0
  if (tiledEdge > 0) {
    const big = await readAt(tiledEdge)
    const tile = det.modelW
    const step = Math.max(1, Math.round(tile * 0.75))
    const bigScale = 1 / big.scale
    for (const y of axisStarts(big.h, tile, step)) {
      for (const x of axisStarts(big.w, tile, step)) {
        const tw = Math.min(tile, big.w - x)
        const th = Math.min(tile, big.h - y)
        if (tw < 48 || th < 48) continue
        const res = await detect({ ...det, scoreThreshold: 0 }, cropRgb(big.rgb, big.w, x, y, tw, th), tw, th, { scoreThreshold: 0.5 })
        tiles++
        for (const f of res.faces) {
          faces.push({
            score: f.score,
            x: (f.x + x) * bigScale, y: (f.y + y) * bigScale,
            w: f.w * bigScale, h: f.h * bigScale,
            kps: f.kps.map(([kx, ky]) => [(kx + x) * bigScale, (ky + y) * bigScale]),
            pass: 'tile',
          })
        }
      }
    }
  }

  // A face both passes found is one face; the tiled one wins ties, since it saw
  // the face at full size.
  const merged = []
  for (const f of faces.slice().sort((a, b) => (b.pass === 'tile') - (a.pass === 'tile') || b.score - a.score)) {
    const clash = merged.find((k) => iou(k, f) > 0.4)
    if (clash) {
      if (f.score > clash.score) Object.assign(clash, f)
      continue
    }
    merged.push(f)
  }

  const kept = merged
    .map((f) => ({ ...refineFromLandmarks(f), pass: f.pass }))
    .sort((a, b) => b.score - a.score)
    .slice(0, FACE_KEEP)
    .map((f) => ({
      score: Math.round(f.score * 1000) / 1000,
      x: round1(f.x), y: round1(f.y), w: round1(f.w), h: round1(f.h),
      kps: f.kps.map(([kx, ky]) => [round1(kx), round1(ky)]),
      pass: f.pass,
    }))

  return {
    width: imgW,
    height: imgH,
    faces: kept,
    rawFaces: wholeRes.faces.length,
    topScore: kept.length ? kept[0].score : 0,
    tiles,
  }
}

