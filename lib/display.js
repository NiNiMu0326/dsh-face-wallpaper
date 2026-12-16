/**
 * Display copies: the source crop rendered at exactly the window's own pixel size.
 *
 * The library's originals are photographs, not screen images — the median file
 * here is 25 MP and the worst is 132 MP, while the window they are painted into
 * is about 1.8 MP of physical pixels. Decoding a whole original to paint a
 * fraction of it is what makes a switch feel heavy: every un-preloaded 下一张
 * pays for 10–80x more pixels than the screen can show, and that is precisely
 * the case while flipping through a batch for the first time.
 *
 * So the host renders, once per photo and window shape, the crop the solver
 * chose at the window's physical size, and the manifest hands the client that
 * crop's geometry instead of the original's. The client's paint arithmetic does
 * not change (`bgW = width * scale` still fills the window) — only the numbers
 * it multiplies and the URL it paints change.
 *
 * Resolution is not traded away: the crop is still mapped 1:1 onto physical
 * pixels. It had to be at least that big to pass the clarity gate, so this is
 * the same number of pixels the browser was already drawing, merely decoded at
 * the size it is drawn rather than at the size it was shot. The only cost is one
 * JPEG re-encode.
 *
 * Copies are keyed by window shape ("<width>x<height>@<dpr>"), so a resize makes
 * a new set and leaves the old ones; `pruneDisplay` keeps the newest few.
 *
 * This module is deliberately free of route code: `scripts/build-display.mjs`
 * renders the same copies ahead of time with the same functions, so the warm
 * cache and the on-demand path cannot disagree about what a copy is.
 */
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'

/** Bump when the crop or the encode changes: it is part of the cache key. */
export const DISPLAY_VERSION = 1

/**
 * How much bigger the source crop has to be than the screen before a copy is
 * worth making. Below this the original is already close to display size, and
 * serving it costs one fewer JPEG encode — which matters when warming 2000 of
 * them.
 */
const GAIN_MIN = 1.15

/** Past this the re-encode is not visible on a 1:1 screen; below it, file size doubles. */
const JPEG_QUALITY = 85

/** `1536x730@1.25` — the window-shape key, in both a query string and a directory name. */
export function displayQuery(viewport, dpr) {
  return `${Math.round(viewport.width)}x${Math.round(viewport.height)}@${roundDpr(dpr)}`
}

/** What the solver needs out of one record entry. Shared with the manifest pass. */
export function subjectOf(entry) {
  return {
    imgW: entry.width,
    imgH: entry.height,
    px0: entry.subject.px0,
    px1: entry.subject.px1,
    py0: entry.subject.py0,
    py1: entry.subject.py1,
    face: entry.face || entry.faces[0],
  }
}

/** Parse the `?c=` value back into `{ viewport, dpr }`, or null for anything else. */
export function parseDisplayQuery(value) {
  const m = /^(\d{2,5})x(\d{2,5})@([\d.]+)$/.exec(String(value || ''))
  if (!m) return null
  const width = Number(m[1])
  const height = Number(m[2])
  const dpr = Number(m[3])
  if (!(width >= 320 && height >= 240 && width <= 10000 && height <= 10000)) return null
  if (!(dpr >= 0.5 && dpr <= 8)) return null
  return { viewport: { width, height }, dpr }
}

/** The directory holding one window shape's copies. */
export function displayDir(dir, viewport, dpr) {
  return path.join(dir, `v${DISPLAY_VERSION}-${displayQuery(viewport, dpr).replace('@', '_')}`)
}

/** The cached copy for one file in one window shape. Always JPEG, whatever the source was. */
export function displayPath(dir, file, viewport, dpr) {
  return path.join(displayDir(dir, viewport, dpr), file.replace(/\.[^.]+$/, '') + '.jpg')
}

/**
 * The source rectangle to render, and the size to render it at, or null when the
 * original is close enough to display size that a copy would not pay.
 *
 * The rectangle is derived from the same solve that produced the client's
 * framing: at scale S the image is painted `imgW * S` CSS pixels wide, and the
 * visor is `viewport.width` of them, so the visible source is `viewport / S`
 * starting at `-offsetX / S`. Both are clamped to the image, because the solver
 * works in floats and the crop must never read outside the file.
 */
export function displayPlan(entry, viewport, dpr, crop) {
  if (!entry || !crop || !crop.ok || !(crop.scale > 0)) return null
  if (!(entry.width > 0) || !(entry.height > 0)) return null
  const S = crop.scale
  const left = Math.max(0, Math.min(entry.width - 1, Math.round(-crop.offsetX / S)))
  const top = Math.max(0, Math.min(entry.height - 1, Math.round(-crop.offsetY / S)))
  const width = Math.max(1, Math.min(entry.width - left, Math.round(viewport.width / S)))
  const height = Math.max(1, Math.min(entry.height - top, Math.round(viewport.height / S)))
  const outW = Math.max(1, Math.round(viewport.width * dpr))
  const outH = Math.max(1, Math.round(viewport.height * dpr))
  if (width * height < outW * outH * GAIN_MIN) return null
  return { left, top, width, height, outW, outH }
}

/**
 * The geometry the client should paint a display copy with.
 *
 * `width * scale` must land on the solved window width — that is the contract
 * `frameFor` relies on — and the copy starts at the window's own origin, so both
 * offsets are zero. The subject spans and face boxes are normalised fractions of
 * that same window and therefore need no adjustment.
 */
export function displayGeometry(plan, viewport) {
  return {
    width: plan.outW,
    height: plan.outH,
    scale: viewport.width / plan.outW,
    offsetX: 0,
    offsetY: 0,
  }
}

/**
 * Render one copy, unless it is already on disk.
 *
 * In-flight requests for the same target share one job: a burst can ask for the
 * same copy twice (the preloader and the switch both do), and two sharp jobs for
 * one file would both decode the 132 MP original to write identical bytes.
 */
const inFlight = new Map()

export async function ensureDisplay(source, plan, target) {
  if (fs.existsSync(target)) return target
  const running = inFlight.get(target)
  if (running) {
    await running
    return target
  }
  const job = (async () => {
    const tmp = target + '.part-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    try {
      // Extract before resize: one decode of the source, then the crop that is
      // actually served, at the size the screen will draw it.
      await sharp(source, { failOn: 'none', limitInputPixels: false })
        .extract({ left: plan.left, top: plan.top, width: plan.width, height: plan.height })
        .resize(plan.outW, plan.outH, { fit: 'fill' })
        .jpeg({ quality: JPEG_QUALITY })
        .toFile(tmp)
      fs.renameSync(tmp, target)
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch (err) { /* best effort */ }
    }
  })()
  inFlight.set(target, job)
  try {
    await job
  } finally {
    inFlight.delete(target)
  }
  return target
}

/**
 * Drop all but the newest `keep` window shapes.
 *
 * Without this a resizing session leaves one copy of the whole library per shape;
 * the disk cost is real and none of the old shapes will ever be asked for again.
 */
export function pruneDisplay(dir, keep = 3) {
  let names
  try { names = fs.readdirSync(dir) } catch (err) { return [] }
  const shapes = names
    .filter((name) => name.startsWith(`v${DISPLAY_VERSION}-`))
    .map((name) => {
      try { return { name, mtime: fs.statSync(path.join(dir, name)).mtimeMs } } catch (err) { return null }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime)
  const removed = []
  for (const shape of shapes.slice(keep)) {
    try {
      fs.rmSync(path.join(dir, shape.name), { recursive: true, force: true })
      removed.push(shape.name)
    } catch (err) { /* a busy copy is dealt with next startup */ }
  }
  return removed
}

/** One dpr, formatted the way a query string and a directory want it. */
function roundDpr(dpr) {
  return String(Math.round(Number(dpr) * 100) / 100)
}
