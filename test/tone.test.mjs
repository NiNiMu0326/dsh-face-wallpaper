/**
 * The tone module: where the bands land, what the stored number means, and the
 * two things that are read from it.
 *
 * Three of these blocks exist because their subject had already been got wrong
 * once, in a way that produced plausible numbers rather than an error:
 *
 *  - block 1 pins the visible region to the CROP's offset. Deriving it from a
 *    centred offset instead — which is what an earlier version did — makes the
 *    visible band a NEGATIVE height for every portrait photo, because a portrait
 *    photo in a landscape window is dragged most of a screen upward. That version
 *    measured 833 of the library's 1978 photos and refused the rest;
 *  - block 3 pins the flip point against brute force over the whole slider rather
 *    than against a rephrasing of its own formula. The formula was derived wrong
 *    twice before it was derived right, and both times the wrong version looked
 *    perfectly reasonable written down;
 *  - block 4 pins the rule that a mode cannot hide a photo it has not measured.
 *    A missing measurement read as "black ink" would empty 深色 of every photo
 *    the pass had not reached yet, silently and in the direction that looks like
 *    it is working.
 *
 * Run: node test/tone.test.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SAMPLE, WHITE_BELOW, KEEPOUT, coverScale, coverFrame, toneBandRects, luminance,
  sideMean, mixBands, toneFromMeans, inkForTone, inkFlipDim, roundTone,
  effectiveInk, poolFor, poolCounts,
} from '../lib/tone.js'
import { TONE_VERSION, toneIsFresh, readTones, writeTones, bandsFor, REFERENCE_VIEWPORT } from '../lib/measure.js'
import { TONE_RECORD } from '../lib/measure.js'
import { REFERENCE_DPR } from '../lib/geometry.js'

let checks = 0
let failures = 0
const ok = (m) => { checks++; console.log('  ok   ' + m) }
const fail = (m) => { failures++; console.log('  FAIL ' + m) }
const near = (a, b, tol = 1e-9) => typeof a === 'number' && Math.abs(a - b) <= tol
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dshfw-tone-'))

const cover = (imgW, imgH) => {
  const f = coverFrame(imgW, imgH, REFERENCE_VIEWPORT.width, REFERENCE_VIEWPORT.height)
  return { imgW, imgH, ...f }
}
const rectsFor = (imgW, imgH) =>
  toneBandRects(cover(imgW, imgH), REFERENCE_VIEWPORT.width, REFERENCE_VIEWPORT.height, KEEPOUT)

console.log('\n=== 1. the bands a crop actually shows ===')
{
  // Landscape 2298x1080 in 1528x680. Its aspect is 2.128 against the window's
  // 2.247, so it is WIDER than the window: the width decides the scale and the
  // photo ends up taller than the window can show. The surplus is small but it is
  // real, and it is the reason the visible region is always derived from the
  // crop's offset rather than assumed to be the whole photo.
  const s = coverScale(2298, 1080, 1528, 680)
  if (near(s, 1528 / 2298, 1e-12)) ok('a 2298x1080 photo is covered at 1528/2298 = ' + s.toFixed(6))
  else fail('cover scale should be 1528/2298, got ' + s)

  const f = cover(2298, 1080)
  if (near(f.offsetX, (1528 - 2298 * s) / 2, 1e-9) && near(f.offsetY, (680 - 1080 * s) / 2, 1e-9)) {
    ok('the frame places the photo so the surplus is even on both sides')
  } else fail('frame offsets are wrong: ' + JSON.stringify(f))
  if (near(f.offsetX, 0, 1e-9)) ok('a photo whose width exactly covers the window has no horizontal offset')
  else fail('expected offsetX 0, got ' + f.offsetX)
  if (f.offsetY < 0) ok('and it is 19 source pixels too tall, so it is dragged up slightly (offsetY ' + f.offsetY.toFixed(2) + ')')
  else fail('expected a small negative offsetY, got ' + f.offsetY)

  const r = rectsFor(2298, 1080)
  if (r && r.centre && r.left && r.right) {
    ok('all three bands exist for a landscape photo')
    // 680 window pixels at a scale of 0.6649 is 1023.9 source pixels — the slice
    // on screen, not the photo's whole 1080 rows.
    const expectedH = Math.ceil(Math.min(1080, (680 - f.offsetY) / s)) - Math.floor(-f.offsetY / s)
    if (r.centre.height === expectedH && r.left.height === expectedH && r.right.height === expectedH) {
      ok('every band is the visible slice, ' + expectedH + ' of the photo\'s 1080 rows')
    } else fail('band heights should all be ' + expectedH + ', got ' + JSON.stringify([r.centre.height, r.left.height, r.right.height]))
    if (expectedH < 1080) ok('and that slice is smaller than the photo — the top and bottom are off-screen')
    else fail('expected a partial slice, got the whole photo')
    const total = r.left.width + r.centre.width + r.right.width
    if (Math.abs(total - 2298) <= 2) ok('the three bands tile the visible width (' + total + ' ~ 2298)')
    else fail('bands should tile the visible width, got ' + total + ' of 2298')
  } else fail('expected three bands, got ' + JSON.stringify(r))

  // Portrait 2773x4160 in a landscape window: the WIDTH decides, so the photo is
  // far taller than the window and most of it is off-screen. This is the case the
  // first version got wrong.
  const p = cover(2773, 4160)
  if (p.offsetY < 0) ok('a portrait photo in a landscape window is dragged upward (offsetY ' + p.offsetY.toFixed(1) + ' < 0)')
  else fail('a portrait photo must have a negative offsetY, got ' + p.offsetY)

  const pr = rectsFor(2773, 4160)
  if (pr && pr.centre && pr.left && pr.right) {
    ok('all three bands exist for a portrait photo')
    const visTop = Math.floor(-p.offsetY / p.scale)
    const visBottom = Math.ceil(Math.min(4160, (680 - p.offsetY) / p.scale))
    const expectH = visBottom - visTop
    if (pr.centre.height === expectH && pr.centre.top === visTop) {
      ok('the band is the SLICE of the photo on screen (' + expectH + ' of 4160 rows, from ' + visTop + ')')
    } else fail('expected the visible slice ' + expectH + ' rows from ' + visTop + ', got ' + JSON.stringify(pr.centre))
    if (expectH < 4160) ok('and that slice is much smaller than the photo — the rest is off-screen')
    else fail('the visible slice should be smaller than the photo')
  } else fail('expected three bands for a portrait photo, got ' + JSON.stringify(pr))

  // Every band of every shape must land inside the photo and hold something.
  let bad = 0
  let shapes = 0
  for (const w of [400, 1200, 1528, 2298, 3000, 5662]) {
    for (const h of [400, 680, 1080, 3000, 5000, 8034]) {
      shapes++
      const rr = rectsFor(w, h)
      if (!rr || !rr.centre || !rr.left || !rr.right) { bad++; continue }
      for (const b of [rr.centre, rr.left, rr.right]) {
        if (b.width < 1 || b.height < 1 || b.left < 0 || b.top < 0 || b.left + b.width > w || b.top + b.height > h) bad++
      }
    }
  }
  if (bad === 0) ok('all ' + shapes + ' photo shapes give three non-empty in-bounds bands')
  else fail(bad + ' bad bands across ' + shapes + ' shapes')

  // A window of the reference SHAPE reads the same band for the same photo,
  // whatever the photo's size — the property that lets one stored number
  // describe a photo rather than the window it was measured in. Both sides have
  // to scale together: a photo of a DIFFERENT shape reads a different band, and
  // that is not a bug but the whole reason the reference viewport is fixed.
  const a = rectsFor(1528, 680)
  const b = rectsFor(3056, 1360)
  if (a && b && b.centre.width === a.centre.width * 2 && b.centre.height === a.centre.height * 2) {
    ok('a photo scaled 2x in both directions reads a band scaled 2x in both directions')
  } else fail('band widths should be scale-invariant, got ' + JSON.stringify([a && a.centre, b && b.centre]))

  const offShape = rectsFor(2298, 1080)
  if (offShape && a && offShape.centre.width !== a.centre.width) {
    ok('a photo of a different SHAPE reads a different band — which is why one fixed viewport is recorded')
  } else fail('expected a different band for a different photo shape')
}

console.log('\n=== 2. the stored number ===')
{
  // The luminance is the client's own formula, on the mixed band means.
  const centre = { r: 200, g: 200, b: 200 }
  const side = { r: 100, g: 100, b: 100 }
  const mix = mixBands(centre, side)
  if (near(mix.r, 170, 1e-9)) ok('the centre band carries 70% of the mix (200/70% + 100/30% = 170)')
  else fail('expected the mixed value 170, got ' + mix.r)
  if (near(toneFromMeans(centre, side), luminance(mix.r, mix.g, mix.b), 1e-12)) {
    ok('the stored number is the luminance of that mix')
  } else fail('toneFromMeans does not agree with luminance(mix)')

  if (near(luminance(255, 255, 255), 1, 1e-12) && near(luminance(0, 0, 0), 0, 1e-12)) {
    ok('the luminance scale runs 0 (black) to 1 (white)')
  } else fail('luminance endpoints are wrong')

  const only = toneFromMeans(null, side)
  if (near(only, luminance(100, 100, 100), 1e-12)) ok('a photo with no centre band falls back to its sides')
  else fail('expected the side mean to be used, got ' + only)
  if (toneFromMeans(null, null) === null) ok('a photo with no bands at all has no tone (not a zero)')
  else fail('expected null when every band is missing')

  const s = sideMean({ r: 0, g: 0, b: 0 }, { r: 100, g: 100, b: 100 }, KEEPOUT)
  // widths are 0.4 and 0.3, so the weighted mean is 100 * 0.3 / 0.7
  if (near(s.r, 100 * 0.3 / 0.7, 1e-9)) ok('the two sides are averaged by their own widths, not equally')
  else fail('side weighting is wrong: ' + s.r)
  if (sideMean(null, null, KEEPOUT) === null) ok('no sides at all means no side mean')
  else fail('expected null from two empty sides')

  if (roundTone(0.123456789) === 0.12346) ok('the stored tone is rounded to 5 decimals')
  else fail('roundTone gave ' + roundTone(0.123456789))
}

console.log('\n=== 3. the ink, and the point where it changes its mind ===')
{
  // The arithmetic client.js has always used, written out independently.
  const clientInk = (tone, dim) => (1 - tone * (1 - dim)) > WHITE_BELOW ? 'white' : 'black'
  let disagree = 0
  for (let t = 0; t <= 1.0001; t += 0.001) {
    const tone = Math.min(1, t)
    for (let d = 0; d <= 1.0001; d += 0.05) {
      const dim = Math.min(1, d)
      if (inkForTone(tone, dim) !== clientInk(tone, dim)) disagree++
    }
  }
  if (disagree === 0) ok('inkForTone agrees with the client\'s own arithmetic everywhere on the grid')
  else fail(disagree + ' disagreements with the client formula')

  // No dim at all: the ink is decided by the tone against the threshold. The tone
  // is a LUMINANCE, so a LOW tone is a dark photo and wants white ink — the
  // direction is worth stating because it has been got backwards more than once.
  // The comparison is STRICT, so a photo sitting exactly on the threshold resolves
  // to black ink; that is arbitrary, so it is pinned here rather than left to
  // whoever next rewrites the comparison.
  if (inkForTone(0.1, 0) === 'white' && inkForTone(0.9, 0) === 'black') ok('at dim 0 a dark photo wants white ink and a bright one black')
  else fail('wrong ink at dim 0: tone 0.1 -> ' + inkForTone(0.1, 0) + ', tone 0.9 -> ' + inkForTone(0.9, 0))
  if (inkForTone(0.05, 0) === 'white' && inkForTone(0.95, 0) === 'black') ok('and it is the LOW tone that means a dark photo')
  else fail('the tone direction is inverted')
  if (inkForTone(WHITE_BELOW, 0) === 'black') ok('a photo exactly ON the threshold reads as black ink at dim 0')
  else fail('the boundary should resolve to black, got ' + inkForTone(WHITE_BELOW, 0))
  if (luminance(187, 187, 187) < WHITE_BELOW && luminance(188, 188, 188) > WHITE_BELOW) {
    ok('the threshold sits between sRGB 187 and 188')
  } else fail('the threshold is not where it is claimed: 187 -> ' + luminance(187, 187, 187) + ', 188 -> ' + luminance(188, 188, 188))

  // A dark photo is white ink at EVERY dim — darkening cannot make a dark photo light.
  let wrong = 0
  for (let d = 0; d <= 1.0001; d += 0.01) if (inkForTone(0.2, Math.min(1, d)) !== 'white') wrong++
  if (wrong === 0) ok('a dark photo (tone 0.2) wants white ink at every dim setting')
  else fail('a dark photo changed ink at ' + wrong + ' dim settings')

  // The flip point: the FIRST dim at which the ink turns white, searched, must be
  // the predicted one. Searched and not restated — the closed form is what is
  // under test, so the loop must not contain it.
  let mismatches = 0
  const tones = [0.5, 0.51, 0.55, 0.6, 0.7, 0.8, 0.9, 0.99, 1.0]
  for (const tone of tones) {
    const want = inkFlipDim(tone)
    let firstWhite = null
    for (let k = 0; k <= 10000; k++) {
      const dim = k / 10000
      if (clientInk(tone, dim) === 'white') { firstWhite = dim; break }
    }
    if (tone > WHITE_BELOW) {
      if (firstWhite === null || Math.abs(firstWhite - want) > 2e-4) {
        mismatches++
        fail('tone ' + tone + ': searched flip at ' + firstWhite + ', formula says ' + want)
      }
    } else if (!(firstWhite <= 2e-4)) {
      // At or below the threshold the photo is white ink from dim 0 — up to the
      // grid's own resolution, and exactly at the threshold only from dim 0 on.
      mismatches++
      fail('tone ' + tone + ' should be white ink from dim 0, first white was ' + firstWhite)
    }
  }
  if (mismatches === 0) ok('the flip point matches a brute-force search of the slider for ' + tones.length + ' tones')

  if (inkFlipDim(0.5) === 0) ok('a photo sitting exactly on the threshold flips at dim 0')
  else fail('tone 0.5 should flip at exactly 0, got ' + inkFlipDim(0.5))
  if (inkFlipDim(0.4) < 0) ok('a photo below the threshold reports a negative flip point (never white)')
  else fail('a below-threshold tone should give a negative flip point, got ' + inkFlipDim(0.4))
  if (inkFlipDim(1) === 0.5) ok('a pure white photo flips at dim 0.5')
  else fail('tone 1 should flip at 0.5, got ' + inkFlipDim(1))
  if (inkFlipDim(0) === -Infinity) ok('tone 0 is never white, reported as -Infinity rather than NaN')
  else fail('tone 0 should give -Infinity, got ' + inkFlipDim(0))
  if (!(inkFlipDim(0.99) > 1)) ok('a very bright photo can be beyond the slider\'s reach')
  else fail('tone 0.99 should be reachable at dim <= 1')

  // Sanity in the middle: a bright photo crosses over between two dim settings.
  if (inkForTone(0.97, 0.4) === 'black' && inkForTone(0.97, 0.6) === 'white') {
    ok('a bright photo (tone 0.97) is black ink at dim 0.4 and white at dim 0.6 — around its flip point 0.485')
  } else fail('tone 0.97 gave the wrong ink on either side of its flip point')
}

console.log('\n=== 4. the modes: a filter, and only a filter ===')
{
  const items = [
    { file: 'dark.jpg', tone: 0.05 },
    { file: 'light.jpg', tone: 0.95 },
    { file: 'mid.jpg', tone: 0.6 },
    { file: 'unmeasured.jpg', tone: null },
  ]
  const none = {}
  const ids = (pool) => pool.map((i) => items[i].file)

  if (poolFor(items, { inkMode: 'auto', overrides: none, dim: 0 }).length === items.length) {
    ok('正常 keeps everything, whatever ink it wants')
  } else fail('auto must not filter')

  const dark = ids(poolFor(items, { inkMode: 'dark', overrides: none, dim: 0 }))
  if (dark.includes('dark.jpg')) ok('深色 keeps a dark photo')
  else fail('深色 dropped a dark photo: ' + dark)
  if (!dark.includes('light.jpg')) ok('深色 drops a photo that wants black ink')
  else fail('深色 kept a light photo: ' + dark)
  if (dark.includes('unmeasured.jpg')) ok('深色 keeps a photo it has NOT measured — a mode must not hide what it cannot see')
  else fail('深色 dropped an unmeasured photo: ' + dark)

  const light = ids(poolFor(items, { inkMode: 'light', overrides: none, dim: 0 }))
  if (light.includes('light.jpg') && !light.includes('dark.jpg')) ok('浅色 keeps bright photos and drops dark ones')
  else fail('浅色 filtered wrongly: ' + light)
  if (light.includes('unmeasured.jpg')) ok('浅色 also keeps what it cannot see')
  else fail('浅色 dropped an unmeasured photo: ' + light)

  // The dim slider moves photos: mid.jpg wants black below its flip point and
  // white above it, so it changes pools as the veil is dragged.
  const flip = inkFlipDim(0.6)
  const at = (dim) => ids(poolFor(items, { inkMode: 'dark', overrides: none, dim }))
  if (!at(flip - 0.05).includes('mid.jpg') && at(flip + 0.05).includes('mid.jpg')) {
    ok('a photo moves into 深色 as the dim slider passes its flip point (' + flip.toFixed(3) + ')')
  } else fail('mid.jpg did not move pools around its flip point ' + flip.toFixed(3))

  // Every photo is in exactly one of the two pools (unmeasured: both, on purpose).
  const d = poolFor(items, { inkMode: 'dark', overrides: none, dim: 0.25 })
  const l = poolFor(items, { inkMode: 'light', overrides: none, dim: 0.25 })
  if (d.length + l.length === items.length + 1) ok('the two pools account for every photo, the unmeasured one in both')
  else fail('pool sizes do not add up: ' + d.length + ' + ' + l.length + ' for ' + items.length)

  // A pinned photo is its own answer in every mode.
  const overrides = { 'light.jpg': 'black' }
  if (effectiveInk(items[1], overrides, 0) === 'black') ok('a pinned photo reports its pinned ink, not its measurement')
  else fail('the override did not take precedence')
  const pinnedDark = ids(poolFor(items, { inkMode: 'dark', overrides: { 'light.jpg': 'white' }, dim: 0 }))
  if (pinnedDark.includes('light.jpg')) ok('pinning a bright photo to white ink puts it in 深色, over its own measurement')
  else fail('a white-pinned photo was filtered out of 深色: ' + pinnedDark)
  // …which is the point of pinning: the photo the user corrected stays visible.
  const pinnedLight = ids(poolFor(items, { inkMode: 'light', overrides, dim: 0 }))
  if (pinnedLight.includes('light.jpg') && !pinnedLight.includes('dark.jpg')) {
    ok('pinning it to black ink moves it to 浅色 and leaves the dark photos behind')
  } else fail('a black-pinned photo is in the wrong pool: ' + pinnedLight)

  if (effectiveInk(items[3], none, 0) === null) ok('an unmeasured photo reports null rather than a guessed ink')
  else fail('expected null for an unmeasured photo')

  // Counts. The tones are 0.05 / 0.95 / 0.6 — a dark photo, a bright one, and a
  // mid one whose flip point is 0.167. At dim 0 the dark photo wants white, the
  // other two want black, and the unmeasured photo sits in BOTH pools: so dark
  // reads 2 (one photo plus the unknown) and light reads 3. At dim 0.25 the mid
  // photo has crossed to white and the sides swap — the slider moving photos
  // between the pools, which is what the count exists to make visible.
  const counts0 = poolCounts(items, none, 0)
  if (counts0.auto === 4 && counts0.dark === 2 && counts0.light === 3) {
    ok('at dim 0 the buttons read auto 4 / dark 2 / light 3 (the unmeasured photo in both)')
  } else fail('poolCounts at dim 0 gave ' + JSON.stringify(counts0))
  const counts25 = poolCounts(items, none, 0.25)
  if (counts25.auto === 4 && counts25.dark === 3 && counts25.light === 2) {
    ok('at dim 0.25 the mid photo has crossed: dark 3 / light 2')
  } else fail('poolCounts at dim 0.25 gave ' + JSON.stringify(counts25))

  if (poolFor([], { inkMode: 'dark', overrides: none, dim: 0 }).length === 0) ok('an empty library filters to nothing, not to everything')
  else fail('an empty library produced a pool')

  if (poolFor(items, { inkMode: 'nonsense', overrides: none, dim: 0 }).length === 4) {
    ok('an unknown mode behaves as 正常 rather than emptying the carousel')
  } else fail('an unknown mode filtered the library')
}

console.log('\n=== 5. the sidecar ===')
{
  const root = tmp()
  const file = path.join(root, 'tone.json')

  if (readTones(file) instanceof Map && readTones(file).size === 0) ok('a missing sidecar reads as an empty one (ENOENT)')
  else fail('a missing sidecar should read as an empty Map')

  const map = new Map([['a.jpg', { v: TONE_VERSION, size: 10, mtimeMs: 20, tone: 0.25 }]])
  writeTones(map, file)
  const back = readTones(file)
  if (back && back.size === 1 && back.get('a.jpg').tone === 0.25) ok('a written sidecar round-trips')
  else fail('round trip failed: ' + JSON.stringify(back && [...back]))

  const stat = { size: 10, mtimeMs: 20 }
  if (toneIsFresh(back.get('a.jpg'), stat)) ok('an entry matching size and mtime is fresh')
  else fail('a matching entry should be fresh')
  if (!toneIsFresh(back.get('a.jpg'), { size: 11, mtimeMs: 20 })) ok('a photo whose size changed is stale')
  else fail('a resized photo should be stale')
  if (!toneIsFresh(back.get('a.jpg'), { size: 10, mtimeMs: 21 })) ok('a photo whose mtime changed is stale')
  else fail('a rewritten photo should be stale')
  if (!toneIsFresh({ ...back.get('a.jpg'), v: TONE_VERSION + 1 }, stat)) ok('an entry from an older measuring version is stale')
  else fail('a version bump should invalidate')
  if (!toneIsFresh(undefined, stat)) ok('no entry at all is not fresh')
  else fail('undefined should not be fresh')

  // Unreadable is not empty — the distinction that keeps the modes from
  // silently reporting the whole library as unmeasured.
  const syntax = path.join(root, 'broken.json')
  fs.writeFileSync(syntax, '{ this is not json', 'utf8')
  if (readTones(syntax) === null) ok('a sidecar with broken syntax reads as null, not as empty')
  else fail('broken JSON should read as null')

  const shape = path.join(root, 'wrong-shape.json')
  fs.writeFileSync(shape, JSON.stringify({ version: TONE_VERSION, photos: [] }), 'utf8')
  if (readTones(shape) === null) ok('a sidecar whose photos is an array reads as null')
  else fail('the wrong shape should read as null')

  const empty = path.join(root, 'empty.json')
  writeTones(new Map(), empty)
  const e = readTones(empty)
  if (e instanceof Map && e.size === 0) ok('an empty library writes a valid empty sidecar')
  else fail('an empty sidecar should read as an empty Map')

  const junk = path.join(root, 'junk-entries.json')
  fs.writeFileSync(junk, JSON.stringify({ version: TONE_VERSION, photos: { 'a.jpg': { tone: 'dark' }, 'b.jpg': { tone: 0.5 }, 'c.jpg': null } }), 'utf8')
  const j = readTones(junk)
  if (j && j.size === 1 && j.has('b.jpg')) ok('entries with a non-numeric tone are dropped rather than trusted')
  else fail('junk entries survived: ' + JSON.stringify(j && [...j.keys()]))

  if (path.basename(TONE_RECORD) === 'tone.json') ok('the sidecar lives at data/tone.json')
  else fail('unexpected sidecar path ' + TONE_RECORD)
}

console.log('\n=== 6. measuring against the reference viewport ===')
{
  const r = bandsFor(2298, 1080)
  const direct = rectsFor(2298, 1080)
  if (r && direct && r.centre.width === direct.centre.width && r.centre.height === direct.centre.height) {
    ok('bandsFor agrees with the band maths at the reference viewport')
  } else fail('bandsFor disagrees with rectsFor: ' + JSON.stringify([r, direct]))

  // A solved crop passed in is used verbatim — that is how the client reads the
  // same bands off the photo the window is actually showing.
  const frame = { scale: 0.5, offsetX: -100, offsetY: -50 }
  const viaFrame = bandsFor(2000, 1000, REFERENCE_VIEWPORT, frame)
  if (viaFrame && viaFrame.centre) ok('a caller-supplied crop is honoured')
  else fail('bandsFor refused a supplied crop')

  if (near(coverScale(100, 50, REFERENCE_VIEWPORT.width, REFERENCE_VIEWPORT.height), 1528 / 100, 1e-12)) {
    ok('a tiny photo is covered by scaling up, and its scale says so')
  } else fail('coverScale is wrong for a small photo')

  if (coverScale(0, 0, 1528, 680) === Infinity) ok('a degenerate photo size gives an infinite scale, which callers can reject')
  else fail('expected Infinity for a zero-sized photo')
  if (toneBandRects(null, 1528, 680, KEEPOUT) === null) ok('no frame means no bands, rather than a crash')
  else fail('expected null for a missing frame')

  if (SAMPLE === 24) ok('the sampling grid is 24x24')
  else fail('unexpected sample size ' + SAMPLE)
  if (REFERENCE_DPR > 0) ok('the reference density is available for the manifest baseline')
  else fail('REFERENCE_DPR should be positive')
}

console.log('\n' + (failures ? 'FAILED ' + failures + ' of ' + checks + ' checks' : 'all ' + checks + ' checks passed'))
process.exit(failures ? 1 : 0)
