/**
 * How dark a photo is where the text sits — the one number the ink decision and
 * the dark/light filter are BOTH read from.
 *
 * ## Why this module exists
 *
 * The browser used to answer this question by painting the photo it had just
 * decoded onto a 24x24 canvas and reading the pixels back (`autoTone` in
 * client.js). That answer is correct but it only exists at paint time: nothing
 * was ever written down, so "which of my 1978 photos want white text" had no
 * answer outside the window that happened to be on screen. The dark/light modes
 * need that answer for the whole library, before the carousel reaches it — so it
 * has to be measurable away from a browser, and it has to be measured the SAME
 * way, or the filter and the ink would disagree about the same photo.
 *
 * Hence a module of pure functions, importing nothing. The host measures with
 * sharp against these; the client decides with these; the test asserts the
 * identity between the closed form and the arithmetic both of them run.
 *
 * ## The measurement
 *
 * Three full-height bands of the WINDOW, averaged on a 24x24 grid each: the
 * conversation band in the middle, and the two outside it. The middle carries
 * 70% of the answer and the sides 30%, as a WEIGHT and not an area — the middle
 * is the narrower region and it still decides, because that is where the text is.
 *
 * The bands are regions of the window, so the photo is read through the paint
 * transform (screen = photo * scale + offset). `cropScale` is that transform's
 * one factor: the larger of the two ratios that make the photo cover the window.
 */
import { KEEPOUT as SOLVER_KEEPOUT } from './geometry.js'

/**
 * The grid a band is averaged on. Also the shape of the measurement's precision:
 * a band thousands of pixels wide goes into 24x24, so a single blown highlight
 * cannot decide the ink on its own.
 */
export const SAMPLE = 24

/** The conversation band's 70%, and the two sides' 30% — see `mixBands`. */
export const CENTRE_WEIGHT = 0.7
export const SIDE_WEIGHT = 0.3

/**
 * Where the automatic ink decision flips, on a darkness scale: 0 is a white
 * area, 1 is a black one. 0.5 is the same as saying "50" on a 0-100 scale where
 * 100 is the blackest, and it sits at a WCAG luminance of 0.5 (about sRGB 188) —
 * light, but nowhere near "only snow and white walls".
 *
 * This is THE number to tune, and it is now load-bearing twice over: it decides
 * the ink, and `inkFlipDim` below turns it into the dim setting at which a photo
 * changes its mind. Those are the same statement read in two directions.
 */
export const WHITE_BELOW = 0.5

/**
 * The window bands, in the crop's own terms.
 *
 * Read from the solver rather than copied: the region the face is kept out of and
 * the region the ink is read from cannot drift apart if there is only one of them.
 */
export const KEEPOUT = SOLVER_KEEPOUT

/** The scale at which a `w`x`h` photo covers a `viewportW`x`viewportH` window. */
export function coverScale(w, h, viewportW, viewportH) {
  return Math.max(viewportW / w, viewportH / h)
}

/**
 * Where a photo painted to COVER a viewport lands, and how big it is drawn.
 *
 * The crop's own numbers, in the crop's own scale: `offset` is where the photo's
 * top-left corner lands relative to the viewport's, so it is NEGATIVE whenever
 * the photo is larger than the viewport — which, for a portrait photo in a
 * landscape window, is always. `scale` is the renderer's `entry.scale`.
 *
 * This is the same transform `frameFor` and `bandMean` use in client.js:
 *
 *     screen = source * scale + offset
 *
 * Derived here only for measuring a whole library before any crop has been
 * solved for a window; a caller that already HAS the solved crop passes its own
 * offsets through instead.
 */
export function coverFrame(imgW, imgH, viewportW, viewportH) {
  const scale = coverScale(imgW, imgH, viewportW, viewportH)
  if (!(scale > 0)) return null
  return {
    scale: scale,
    offsetX: (viewportW - imgW * scale) / 2,
    offsetY: (viewportH - imgH * scale) / 2,
  }
}

/**
 * One band of the window, in SOURCE pixels, for a photo painted under `frame`.
 *
 * The band is `[from, to)` of the window's width and the whole of its height,
 * run backwards through the paint transform and intersected with what the window
 * actually shows. Two things that look like details and are not:
 *
 *  - the visible region is derived from the CROP's offset, not from a centred
 *    one. A portrait photo in a landscape window is dragged most of a screen
 *    upward, so only a slice of it is on screen; averaging the whole thing would
 *    read pixels nobody can see. Getting this sign wrong is what made an earlier
 *    version of this refuse every portrait photo in the library;
 *  - `scale` is the renderer's, not `imgW / viewportW`. The two agree only for a
 *    photo whose aspect exactly matches the window's.
 */
export function toneBandRects(frame, viewportW, viewportH, band) {
  if (!frame || !(frame.scale > 0)) return null
  const { scale, offsetX, offsetY } = frame
  const visLeft = Math.max(0, -offsetX / scale)
  const visRight = Math.min(frame.imgW, (viewportW - offsetX) / scale)
  const visTop = Math.max(0, -offsetY / scale)
  const visBottom = Math.min(frame.imgH, (viewportH - offsetY) / scale)
  if (!(visRight > visLeft) || !(visBottom > visTop)) return null
  const rect = (from, to) => {
    const x0 = Math.max(visLeft, (from * viewportW - offsetX) / scale)
    const x1 = Math.min(visRight, (to * viewportW - offsetX) / scale)
    if (!(x1 - x0 >= 1)) return null
    return {
      left: Math.floor(x0),
      top: Math.floor(visTop),
      width: Math.max(1, Math.ceil(x1) - Math.floor(x0)),
      height: Math.max(1, Math.ceil(visBottom) - Math.floor(visTop)),
    }
  }
  const centre = rect(band.left, band.right)
  const left = rect(0, band.left)
  const right = rect(band.right, 1)
  if (!centre && !left && !right) return null
  return { centre: centre, left: left, right: right }
}

/** WCAG relative luminance of an sRGB triple. Same formula as client.js. */
export function luminance(r, g, b) {
  const lin = (c) => {
    const s = Math.min(255, Math.max(0, c)) / 255
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

/**
 * The two sides as one average, weighted by their own widths.
 *
 * An area average of what is actually outside the band, not an equal vote for a
 * wide left side and a narrow right one. Null when neither side holds any photo.
 */
export function sideMean(left, right, band) {
  if (!left) return right || null
  if (!right) return left
  const lw = band.left
  const rw = 1 - band.right
  if (!(lw + rw > 0)) return null
  return {
    r: (left.r * lw + right.r * rw) / (lw + rw),
    g: (left.g * lw + right.g * rw) / (lw + rw),
    b: (left.b * lw + right.b * rw) / (lw + rw),
  }
}

/** The conversation band carries 70% of the answer, the sides 30%. */
export function mixBands(centre, side) {
  if (!centre) return side || null
  if (!side) return centre
  const total = CENTRE_WEIGHT + SIDE_WEIGHT
  return {
    r: (centre.r * CENTRE_WEIGHT + side.r * SIDE_WEIGHT) / total,
    g: (centre.g * CENTRE_WEIGHT + side.g * SIDE_WEIGHT) / total,
    b: (centre.b * CENTRE_WEIGHT + side.b * SIDE_WEIGHT) / total,
  }
}

/**
 * The stored number: the luminance of those three bands, 0 (black) to 1 (white).
 *
 * LUMINANCE and not darkness, so that the one line that turns it into an ink is
 * the same line the arithmetic below is checked against.
 *
 * No dim is folded in, and that is the point: the dim veil multiplies the photo's
 * pixels by `1 - dim`, which is invertible, so the measurement is taken once and
 * every dim setting is derived from it. A stored "this photo wants white" would
 * have to be re-measured every time the slider moved.
 */
export function toneFromMeans(centre, side) {
  const mix = mixBands(centre, side)
  if (!mix) return null
  return luminance(mix.r, mix.g, mix.b)
}

/** Round to the precision the sidecar stores, so two runs compare equal. */
export function roundTone(lum) {
  return Math.round(lum * 1e5) / 1e5
}

/**
 * The ink a photo wants at a given dim, for a photo whose `tone` is known.
 *
 * EXACTLY the arithmetic client.js has always used to pick the ink: multiply the
 * measured pixels by the veil, take the luminance, turn it into a darkness, and
 * compare against the one threshold. `tone` IS that luminance, so this is the
 * same sentence with the sampling replaced by the stored answer.
 */
export function inkForTone(tone, dim) {
  const keep = 1 - (Number(dim) || 0)
  const darkness = 1 - tone * keep
  return darkness > WHITE_BELOW ? 'white' : 'black'
}

/**
 * The dim setting at which a photo changes its mind — its own personal tipping
 * point, and the reason the filter can follow the slider.
 *
 * Solve `1 - tone * (1 - dim) = WHITE_BELOW` for dim:
 *
 *     1 - tone + tone * dim = 0.5   ->   dim = (tone - 0.5) / tone
 *
 * FLIPPABLE only when `tone > WHITE_BELOW`: a photo whose measured luminance is
 * already at or below the threshold is black ink at every dim, and comes back as
 * a negative number rather than as a special case the caller has to remember.
 * Above 1 it never flips either — the slider cannot reach it.
 *
 * Not a search. An earlier pass at this assumed a binary search over the slider;
 * the veil is a multiplication, so the point is one division, and the test asserts
 * this against brute force over the whole slider rather than against a rephrasing
 * of itself.
 */
export function inkFlipDim(tone) {
  if (!(tone > 0)) return -Infinity
  return (tone - WHITE_BELOW) / tone
}

/**
 * The ink every mode derives from: the user's own choice first, then the
 * measurement.
 *
 * A photo the user pinned is its own answer in every mode — that is what pinning
 * means, and it is also why a pinned photo can never be filtered out from under
 * them. A photo with no measurement yet (`tone` null) reports null rather than a
 * guess, and the pool keeps it: a mode that cannot see a photo must not be able
 * to hide it.
 */
export function effectiveInk(item, overrides, dim) {
  const pinned = item && overrides ? overrides[item.file] : null
  if (pinned === 'white' || pinned === 'black') return pinned
  const tone = item ? item.tone : null
  if (typeof tone !== 'number' || !Number.isFinite(tone)) return null
  return inkForTone(tone, dim)
}

/**
 * Which photos a mode shows, as indices into the manifest.
 *
 * The modes are a FILTER and nothing else: they decide which photos are in the
 * round, never the order it walks them in and never the ink that is used. That
 * orthogonality is the whole design — 深色+随机, 浅色+顺序 and 正常+倒序 are the
 * same three lines of code with a different pool behind them.
 *
 * `auto` returns everything, including photos that disagree with each other,
 * which is the behaviour that shipped before this existed.
 *
 * The dim setting is an argument and not a constant because the veil really does
 * change which ink reads better, so dragging the slider moves photos between the
 * pools. Dropping dim here to keep the pools still would mean shipping a filter
 * whose answer disagrees with the ink on screen.
 */
export const INK_MODES = ['auto', 'dark', 'light']

export function poolFor(items, opts) {
  const list = Array.isArray(items) ? items : []
  const mode = opts && opts.inkMode
  const all = list.map((_, i) => i)
  if (mode !== 'dark' && mode !== 'light') return all
  const overrides = (opts && opts.overrides) || null
  const dim = opts ? opts.dim : 0
  const want = mode === 'dark' ? 'white' : 'black'
  return all.filter((i) => {
    const ink = effectiveInk(list[i], overrides, dim)
    return ink === null || ink === want
  })
}

/**
 * How many photos each mode would show.
 *
 * NOT what the dock displays — the client counts its own buttons, because
 * everything this depends on (the mode, the pins, the dim slider) moves without a
 * reload and a number sent once per manifest fetch is wrong until the next one.
 * This is the REFERENCE reading of the same rule: what `scripts/diag-tone.mjs`
 * compares the client's counting against, and what `test/tone.test.mjs` pins the
 * contract with. It is also the reason `poolIndices` in client.js is allowed to be
 * a second copy of the rule at all — a copy with an oracle beside it.
 */
export function poolCounts(items, overrides, dim) {
  const list = Array.isArray(items) ? items : []
  const counts = { auto: list.length, dark: 0, light: 0 }
  for (let i = 0; i < list.length; i++) {
    const ink = effectiveInk(list[i], overrides, dim)
    if (ink === null) { counts.dark++; counts.light++; continue }
    counts[ink === 'white' ? 'dark' : 'light']++
  }
  return counts
}
